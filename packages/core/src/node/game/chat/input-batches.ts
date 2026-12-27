import { randomUUID } from "node:crypto";

import { ORPCError } from "@orpc/server";

import { agentRunSchema, hostInputBatchSchema, type AgentRun } from "../../../shared/game";
import {
  inputReceiptSchema,
  type HostInputBatch,
  type ReceivedInput,
} from "../../agent/input-batch";
import type { PiHistory } from "../../agent/pi-history";
import { roomDirectoryForDatabase } from "../../sessions/session-paths";
import { chatField } from "../../storage/session-database";
import { playerTurnPrompt, type PlayerTurn } from "../player-turn";
import type { ChatStore } from "./store";
import type { RoomState } from "./types";

/** 批次快照在内部表保存并关联主持运行记录；接收依据 Pi 落盘回执，不以运行完成作为接收条件。 */
export class ChatInputBatches {
  constructor(
    private readonly store: ChatStore,
    private readonly history?: PiHistory,
  ) {}

  prepared(state: RoomState): AgentRun[] {
    return state.db
      .all(
        state.db.query
          .selectFrom("chat_runs")
          .select("data")
          .where(chatField("inputBatch.state"), "=", "prepared")
          .orderBy("sequence", "asc"),
      )
      .map((row) => agentRunSchema.parse(JSON.parse(row.data)));
  }

  assertResolved(state: RoomState) {
    if (this.prepared(state).length)
      throw new ORPCError("CONFLICT", {
        message: "有尚未送达主持的行动，请房主先重试或放弃该批次；期间可以仅聊天。",
      });
  }

  isPreparedSource(state: RoomState, messageId: string) {
    return this.prepared(state).some((run) =>
      this.get(state, run.inputBatch!.id).sourceIds.includes(messageId),
    );
  }

  create(sourceIds: string[], turns: PlayerTurn[]): HostInputBatch {
    return { id: randomUUID(), state: "prepared", sourceIds, turns };
  }

  save(state: RoomState, runId: string, batch: HostInputBatch) {
    state.db.run(
      state.db.query
        .insertInto("chat_input_batches")
        .values({ id: batch.id, run_id: runId, data: JSON.stringify(batch) }),
    );
  }

  get(state: RoomState, id: string): HostInputBatch {
    const row = state.db.get(
      state.db.query.selectFrom("chat_input_batches").select("data").where("id", "=", id),
    );
    if (!row) throw new Error("主持输入批次记录缺失");
    return hostInputBatchSchema.parse(JSON.parse(row.data));
  }

  prompt(batch: HostInputBatch) {
    return playerTurnPrompt(batch.turns);
  }

  receive(state: RoomState, receipt: ReceivedInput) {
    const run = this.store.run(state, receipt.runId);
    if (run.inputBatch?.id !== receipt.batchId) throw new Error("主持输入接收批次不匹配");
    if (run.inputBatch.state === "received") return;
    if (run.inputBatch.state !== "prepared") throw new Error("批次已放弃，不能接收");
    this.store.transaction(state, () => {
      this.consume(state, this.get(state, run.inputBatch!.id), "received");
      this.store.saveRun(state, {
        ...run,
        inputBatch: { ...run.inputBatch!, state: "received" },
        pi: receipt.reference,
      });
    });
  }

  /** 非 Pi 宿主没有原生回执时，仅在成功返回后确认；失败仍保留原批次。 */
  complete(state: RoomState, runId: string) {
    const run = this.store.run(state, runId);
    if (run.inputBatch?.state !== "prepared") return;
    this.store.transaction(state, () => {
      this.consume(state, this.get(state, run.inputBatch!.id), "received");
      this.store.saveRun(state, {
        ...run,
        inputBatch: { ...run.inputBatch!, state: "received" },
      });
    });
  }

  private consume(state: RoomState, batch: HostInputBatch, status: "received" | "abandoned") {
    state.db.run(
      state.db.query
        .updateTable("chat_input_batches")
        .set({ data: JSON.stringify({ ...batch, state: status }) })
        .where("id", "=", batch.id),
    );
    for (const id of batch.sourceIds) {
      const source = this.store.message(state, id);
      if (source.kind === "message" && source.pendingAgent)
        this.store.save(state, { ...source, pendingAgent: undefined });
    }
  }

  abandon(state: RoomState, run: AgentRun): AgentRun {
    if (run.inputBatch?.state === "abandoned") return run;
    if (run.inputBatch?.state !== "prepared")
      throw new ORPCError("CONFLICT", { message: "该批次已送达，不能放弃或重送" });
    return this.store.transaction(state, () => {
      this.consume(state, this.get(state, run.inputBatch!.id), "abandoned");
      return this.store.saveRun(state, {
        ...run,
        status: "cancelled",
        error: "未送达的行动已放弃。",
        inputBatch: { ...run.inputBatch!, state: "abandoned" },
      });
    });
  }

  async recover(state: RoomState) {
    const prepared = this.prepared(state);
    if (!prepared.length || !this.history) return;
    const receipts = await this.history.inputBatches(roomDirectoryForDatabase(state.db));
    for (const receipt of receipts) {
      inputReceiptSchema.parse(receipt);
      if (
        prepared.some((run) => run.id === receipt.runId && run.inputBatch?.id === receipt.batchId)
      )
        this.receive(state, receipt);
    }
  }
}
