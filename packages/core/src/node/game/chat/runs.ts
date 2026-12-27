import { randomUUID } from "node:crypto";

import { ORPCError } from "@orpc/server";

import { chatText } from "../../../shared/agent-message";
import type { AgentRun, AiConfig, ChatMessage } from "../../../shared/game";
import type { MentionTarget } from "../../../shared/mentions";
import { gameStatePrompt } from "../../sessions/game-context";
import { readLaunchConfig, readLaunchRoom } from "../../sessions/launch-db";
import { launchStart } from "../../sessions/launch-store";
import { isSessionActive, roomDirectory } from "../../sessions/session-store";
import { readCompactionSettings } from "../compaction-settings";
import { companionCharacters, companionContext, readCompanions } from "../companion";
import type { ChatDice } from "./dice";
import type { ChatInputBatches } from "./input-batches";
import type { ChatMentionQueue } from "./mention-queue";
import { messageOperationId, resolveMessageDraft } from "./message-draft";
import type { ChatNarration } from "./narration";
import type { ChatRunDiagnostics } from "./run-diagnostics";
import { createRunEventBuffer } from "./run-events";
import type { ChatSteering } from "./steering";
import type { ChatTurnQueue } from "./turn-queue";
import type { ChatContext, RoomState, RunOptions, CompanionChain, Runtime } from "./types";
import { isDirectMention, NoCompanionResponseError } from "./types";

type RunContext = Pick<ChatContext, "root" | "store" | "activity" | "credentials" | "isClosing"> & {
  runtime: Runtime;
  inputs: ChatInputBatches;
  steering: ChatSteering;
  queue: ChatTurnQueue;
  narration: ChatNarration;
  dice: Pick<ChatDice, "requestAndWaitForDice" | "failPending">;
  diagnostics: ChatRunDiagnostics;
  mentions: ChatMentionQueue;
};

/** AI 回合执行、流式预览投影与队友接续。 */
export class ChatRuns {
  constructor(private readonly context: RunContext) {}

  actionCompanions(state: RoomState) {
    return readCompanions(state.db)
      .filter((item) => ["active", "eager"].includes(item.initiative.level))
      .map((item) => item.id);
  }

  afterActionChain(state: RoomState): CompanionChain {
    return {
      remainingIds: readCompanions(state.db)
        .filter((item) => item.initiative.level !== "active")
        .map((item) => item.id),
    };
  }

  reactToAction(state: RoomState, source: ChatMessage, ids: string[], kick = true) {
    this.context.mentions.defer(
      state,
      async (alive) => {
        await this.continueCompanions(
          state,
          source.roomId,
          source.id,
          source.sequence,
          {
            remainingIds: ids,
            beforeHost: { source },
          },
          new AbortController().signal,
          alive,
        );
      },
      kick,
    );
  }

  start(
    state: RoomState,
    runRecord: AgentRun,
    prompt: string,
    auth: { config: AiConfig },
    options: RunOptions = {},
  ) {
    if (state.closed) throw new ORPCError("UNAVAILABLE", { message: "冒险正在关闭，请稍后重试" });
    runRecord = { ...runRecord, runId: runRecord.runId ?? runRecord.id };
    const abort = new AbortController();
    const running = {
      id: runRecord.id,
      runId: runRecord.runId ?? runRecord.id,
      abort,
      done: Promise.resolve(),
    };
    const failDice = () => {
      try {
        this.context.dice.failPending(state, running.runId);
      } catch {
        /* 持久化失败时保留数据库状态，运行收尾及重启恢复会重试。 */
      }
    };
    abort.signal.addEventListener("abort", failDice, { once: true });
    this.context.activity.startRun(state, running);
    const resources = this.context.diagnostics.resources(state);
    state.events.emit("change");
    resources.metrics.start(runRecord, auth.config.provider, auth.config.model);
    running.done = (async () => {
      const { store } = this.context;
      const submittedOperations = new Set<string>();
      const createBuffer = (run: AgentRun) =>
        createRunEventBuffer(
          store,
          state,
          resources,
          run,
          abort,
          submittedOperations,
          options.initializationOnly,
        );
      let buffer = createBuffer(runRecord);
      let hostTurn: string | undefined;
      let withdrewAction = false;
      let completed = false;
      let submittedPublicMessage = false;
      let missingHostMessage = false;
      let mentionChain = options.mentionChain;
      const hostMentionedIds = new Set<string>();
      try {
        buffer.model(auth.config.provider, auth.config.model);
        const targets = await this.context.mentions.targets(state);
        const stateContext = options.companion
          ? await companionContext(state.db, options.companion, {
              targets,
              trigger: options.triggerMessage
                ? {
                    id: options.triggerMessage.id,
                    authorId: options.triggerMessage.author.id,
                    authorKind: options.triggerMessage.author.kind,
                    text: chatText(options.triggerMessage),
                    mentions: options.triggerMessage.mentions,
                  }
                : undefined,
            })
          : await gameStatePrompt(state.db);
        abort.signal.throwIfAborted();
        await this.context.runtime.run({
          roomDirectory: roomDirectory(this.context.root, runRecord.roomId),
          runId: runRecord.id,
          requestId: options.requestId,
          text: options.companion
            ? `${stateContext}\n${isDirectMention(options) ? "你被直接 @ 了，请回应 trigger 中的具体消息，不要保持沉默。" : options.companionChain?.beforeHost ? `玩家刚发送了待裁定行动：${JSON.stringify(chatText(options.companionChain.beforeHost.source))}。判断是否提交自己的配合、准备或推进冒险的行动；只声明意图，不预先描述结果。没有必要则沉默。` : "请判断此刻是否需要回应，也可以声明推动冒险的行动。"}`
            : `${stateContext}\n${this.playerHostContext(targets)}\n${prompt}`,
          inputBatch: options.inputBatch,
          onInputReceived: (receipt) => {
            buffer.flush();
            this.context.inputs.receive(state, receipt);
            buffer.reload();
          },
          companion: options.companion,
          withdrawAction: options.companion
            ? async (messageId) => {
                abort.signal.throwIfAborted();
                const converted = store.transaction(state, () =>
                  this.context.queue.convertToChat(state, messageId, options.companion!.id),
                );
                withdrewAction = true;
                hostTurn = undefined;
                return converted;
              }
            : undefined,
          hostChat: options.hostChat,
          requireResponse: Boolean(options.companion && isDirectMention(options)),
          mentionTargets: targets,
          compaction: readCompactionSettings(state.db)[options.companion ? "companion" : "host"],
          ...auth,
          signal: abort.signal,
          initialSteering: options.steeringBatch,
          takeSteering:
            options.companion || options.hostChat
              ? undefined
              : () => {
                  if (abort.signal.aborted) return;
                  buffer.flush();
                  const latest = buffer.latest();
                  const next: AgentRun = {
                    id: randomUUID(),
                    runId: running.runId,
                    sequence: 0,
                    revision: 0,
                    anchorSequence: 0,
                    roomId: latest.roomId,
                    senderId: "agent",
                    nickname: "主持人",
                    agentMessages: [],
                    attemptId: randomUUID(),
                    createdAt: new Date().toISOString(),
                    status: "running",
                    modelInfo: latest.modelInfo,
                  };
                  return this.context.steering.claim(state, running.runId, latest, next);
                },
          onSteering:
            options.companion || options.hostChat
              ? undefined
              : (received) => {
                  buffer.flush();
                  const previous = buffer.latest();
                  buffer.close();
                  const next = this.context.steering.receive(state, received);
                  resources.liveDetails.finish(previous.id);
                  running.id = next.id;
                  submittedPublicMessage = false;
                  buffer = createBuffer(next);
                  resources.metrics.start(next, auth.config.provider, auth.config.model);
                  state.events.emit("change");
                },
          onDetail: (detail) => buffer.detail(detail),
          onHistory: (reference) => buffer.history(reference),
          rollDice:
            options.companion ||
            options.hostChat ||
            (readLaunchConfig(state.db) && readLaunchRoom(state.db).openingRunId === runRecord.id)
              ? undefined
              : async (diceOptions) => {
                  buffer.flush();
                  return this.context.dice.requestAndWaitForDice(
                    state,
                    buffer.latest(),
                    diceOptions,
                    abort,
                  );
                },
          onContextWindow: (tokens) => {
            buffer.model(auth.config.provider, auth.config.model, tokens);
            resources.metrics.contextWindow(buffer.latest(), tokens);
            state.events.emit("change");
          },
          onContextTokens: (tokens) => {
            buffer.contextTokens(auth.config.provider, auth.config.model, tokens);
            resources.metrics.contextTokens(buffer.latest(), tokens);
            state.events.emit("change");
          },
          onAgentEvent: (event) => buffer.event(event, targets),
          onSubmitMessageError: (id) =>
            buffer.preview.finish(messageOperationId(running.runId, id)),
          submitMessage: options.initializationOnly
            ? undefined
            : (submitted) => {
                abort.signal.throwIfAborted();
                const current = buffer.latest();
                if (state.closed || completed || this.context.activity.running(state) !== running)
                  throw new Error("当前运行已结束");
                const { operationId } = submitted;
                let messageId: string | undefined;
                try {
                  const {
                    author,
                    intent,
                    mentions: confirmed,
                  } = resolveMessageDraft(current, targets, submitted, "submit");
                  const action = intent === "action";
                  const payload = { sender: current.senderId, ...submitted };
                  buffer.markToolCall();
                  const result = store.transaction(
                    state,
                    () => {
                      const existing = store.messageOperation(state, operationId, payload);
                      if (existing) return { messageId: existing, jobs: [] };
                      if (withdrewAction) throw new Error("已撤回行动，请结束本轮");
                      if (action) this.context.queue.replacePending(state, current.senderId);
                      const draft = buffer.preview.get(operationId);
                      const saved = store.submitPublicMessage(state, {
                        id: draft?.id ?? randomUUID(),
                        roomId: current.roomId,
                        sourceRunId: current.id,
                        runId: running.runId,
                        replyToMessageId: current.replyToMessageId,
                        createdAt: draft?.createdAt,
                        author,
                        draft: { text: submitted.text, intent, mentions: confirmed },
                      });
                      store.saveMessageOperation(state, operationId, saved.id, payload);
                      const jobs =
                        confirmed.length &&
                        !options.singleTurn &&
                        !this.context.isClosing() &&
                        isSessionActive(state.db)
                          ? this.context.mentions.prepare(
                              state,
                              saved,
                              targets,
                              (mentionChain ??= this.context.mentions.chain(state)),
                            )
                          : [];
                      return { messageId: saved.id, jobs, saved };
                    },
                    ({ jobs }) => this.context.mentions.register(state, jobs),
                  );
                  messageId = result.messageId;
                  if (result.saved) {
                    // 插话后重放上一段的调用只返回原 ID，不能算作当前分段的回复。
                    submittedPublicMessage = true;
                    if (action) hostTurn = chatText(result.saved);
                    if (!options.companion)
                      for (const ref of confirmed) hostMentionedIds.add(ref.id);
                  }
                  return { messageId };
                } finally {
                  buffer.preview.finish(operationId, messageId);
                }
              },
        });
        const handlesInputReceipt =
          typeof this.context.runtime.handlesInputReceipt === "function"
            ? this.context.runtime.handlesInputReceipt(auth.config)
            : this.context.runtime.handlesInputReceipt === true;
        if (options.inputBatch && (!this.context.runtime.history || handlesInputReceipt)) {
          buffer.flush();
          this.context.inputs.complete(state, runRecord.id);
          buffer.reload();
        }
        if (options.companion) {
          abort.signal.throwIfAborted();
          if (isDirectMention(options) && !submittedPublicMessage && !withdrewAction)
            throw new NoCompanionResponseError();
        }
        const persistenceError = buffer.error();
        if (persistenceError) throw persistenceError;
        buffer.flush();
        let latest = buffer.latest();
        if (
          !abort.signal.aborted &&
          readLaunchConfig(state.db) &&
          readLaunchRoom(state.db).openingRunId === latest.id &&
          launchStart(state.db).opening.mode === "ai" &&
          !submittedPublicMessage
        )
          throw new Error("AI 开场未生成叙事");
        if (
          !abort.signal.aborted &&
          !options.companion &&
          !options.initializationOnly &&
          !submittedPublicMessage &&
          latest.agentMessages.length
        ) {
          missingHostMessage = true;
          throw new Error("主持未提交公开消息");
        }
        const manualHostTurn = Boolean(
          !abort.signal.aborted &&
          hostTurn &&
          (this.context.inputs.prepared(state).length > 0 ||
            this.context.queue.mode(state) === "manual" ||
            (readLaunchConfig(state.db) && readLaunchRoom(state.db).opening !== "complete")),
        );
        latest = store.transaction(state, () => {
          const anchorSequence = store.latestMessageSequence(state);
          const saved = store.saveRun(state, {
            ...latest,
            anchorSequence,
            internal: true,
            status: abort.signal.aborted ? "cancelled" : "complete",
          });
          if (
            !abort.signal.aborted &&
            readLaunchConfig(state.db) &&
            readLaunchRoom(state.db).openingRunId === latest.id
          )
            this.context.narration.completeOpening(state, latest.roomId);
          return saved;
        });
        completed = true;
        if (
          !options.singleTurn &&
          !abort.signal.aborted &&
          !state.closed &&
          !this.context.isClosing() &&
          isSessionActive(state.db)
        ) {
          if (
            hostTurn ||
            options.react ||
            options.companionChain?.remainingIds.length ||
            options.companionChain?.beforeHost
          )
            this.context.mentions.defer(state, async (alive) => {
              if (!alive() || abort.signal.aborted) return;
              if (options.companionChain?.beforeHost) {
                await this.continueCompanions(
                  state,
                  latest.roomId,
                  latest.id,
                  latest.sequence,
                  options.companionChain,
                  abort.signal,
                  alive,
                );
                return;
              }
              if (hostTurn && !manualHostTurn) {
                const hostAuth = options.companion
                  ? await this.context.credentials(latest.roomId)
                  : auth;
                if (!alive() || abort.signal.aborted) return;
                if (this.context.queue.mode(state) === "auto") {
                  const pending = this.context.queue.pendingMessages(state);
                  if (!pending.length) return;
                  this.followup(
                    state,
                    latest.roomId,
                    latest.id,
                    this.context.queue.hostPrompt(
                      state,
                      this.context.queue.pendingTurns(state, pending),
                      pending,
                    ),
                    hostAuth,
                    {
                      companionChain: options.companionChain && {
                        remainingIds: [
                          ...new Set([
                            ...options.companionChain.remainingIds,
                            ...(!mentionChain
                              ? readCompanions(state.db)
                                  .filter((item) => item.initiative.level === "eager")
                                  .map((item) => item.id)
                              : []),
                          ]),
                        ],
                      },
                      mentionChain,
                      consumePending: pending,
                    },
                  );
                  return;
                }
              }
              let chain = options.companionChain;
              if (!hostTurn && options.react) {
                const ids = readCompanions(state.db).map((item) => item.id);
                // 轮换起点，避免每次都由同一名队友先表达观点。
                const offset = ids.length ? latest.sequence % ids.length : 0;
                chain = { remainingIds: [...ids.slice(offset), ...ids.slice(0, offset)] };
              }
              if (chain && hostMentionedIds.size)
                chain = {
                  ...chain,
                  remainingIds: chain.remainingIds.filter((id) => !hostMentionedIds.has(id)),
                };
              if (chain?.remainingIds.length)
                await this.continueCompanions(
                  state,
                  latest.roomId,
                  latest.id,
                  latest.sequence,
                  chain,
                  abort.signal,
                  alive,
                  options.mentionChain,
                );
            });
        }
      } catch (error) {
        if (completed) return;
        // 模型错误可能包含请求地址或凭据，公开记录使用固定错误信息。
        try {
          buffer.flush();
          const latest = buffer.latest();
          const persistenceFailed = Boolean(buffer.error());
          store.transaction(state, () =>
            store.saveRun(state, {
              ...latest,
              anchorSequence: store.latestMessageSequence(state),
              status: abort.signal.aborted && !persistenceFailed ? "cancelled" : "failed",
              ...(latest.inputBatch?.state !== "prepared" &&
              !abort.signal.aborted &&
              !persistenceFailed
                ? { retryable: !buffer.hasToolCall() }
                : {}),
              ...(error instanceof NoCompanionResponseError ? { internal: false } : {}),
              error:
                abort.signal.aborted && !persistenceFailed
                  ? undefined
                  : missingHostMessage
                    ? "主持未通过 submit_message 提交公开消息，请检查模型的工具调用支持。"
                    : error instanceof NoCompanionResponseError
                      ? "队友未能生成有效回应，请重新点名。"
                      : latest.inputBatch?.state === "prepared"
                        ? "行动尚未送达主持，请房主重试或放弃该批次；期间可以仅聊天。"
                        : "生成失败，请检查模型配置或网络，然后发送新消息继续。",
            }),
          );
        } catch {
          /* 数据库不可写时不广播未持久化状态；重启时恢复为中断。 */
        }
        if (options.companionChain?.beforeHost && !abort.signal.aborted && !state.closed) {
          this.context.mentions.defer(state, async (alive) => {
            await this.continueCompanions(
              state,
              runRecord.roomId,
              runRecord.id,
              runRecord.sequence,
              options.companionChain!,
              abort.signal,
              alive,
            );
          });
        }
      } finally {
        try {
          buffer.close();
        } catch {
          /* 忽略清理错误。 */
        }
        failDice();
        abort.signal.removeEventListener("abort", failDice);
        resources.liveDetails.finish(buffer.latest().id);
        this.context.activity.finishRun(state, running);
        // 预写开场要求运行槽空闲，必须等初始化运行释放后再触发播放。
        if (completed) this.context.narration.kickNarration(state, runRecord.roomId);
        this.context.mentions.kick(state);
        if (!options.companion) {
          try {
            this.context.steering.hold(state, running.runId);
          } catch {
            /* 下次访问恢复。 */
          }
        }
        state.events.emit("change");
      }
    })();
  }

  private playerHostContext(targets: readonly MentionTarget[]) {
    const players = targets
      .filter((target) => target.kind !== "host")
      .map((target) => ({
        playerId: target.id,
        characterId: target.characterId,
        name: target.characterName ?? target.nickname,
      }));
    return `本轮玩家与控制角色（playerId 为点名身份）：${JSON.stringify(players)}`;
  }

  private async continueCompanions(
    state: RoomState,
    roomId: string,
    sourceId: string,
    _sourceSequence: number,
    chain: CompanionChain,
    signal: AbortSignal,
    alive: () => boolean = () => true,
    mentionChain?: RunOptions["mentionChain"],
  ) {
    if (mentionChain && mentionChain.started >= mentionChain.limit) return;
    if (
      chain.beforeHost &&
      !this.context.queue
        .pendingMessages(state)
        .some((item) => item.id === chain.beforeHost!.source.id)
    )
      return;
    const characters = await companionCharacters(state.db);
    const companions = readCompanions(state.db);
    for (let index = 0; index < chain.remainingIds.length; index++) {
      if (!alive() || signal.aborted || state.closed || this.context.isClosing()) return;
      const companion = companions.find((item) => item.id === chain.remainingIds[index]);
      const character =
        companion &&
        characters.find(
          (item) =>
            item.id === companion.characterId &&
            item.controllerId === companion.id &&
            item.aiConfigured,
        );
      if (!companion || !character) continue;
      if (chain.beforeHost) {
        if (
          this.context.queue
            .pendingMessages(state)
            .some((item) => item.kind === "message" && item.author.id === companion.id)
        )
          continue;
      }
      let auth;
      try {
        auth = await this.context.credentials(roomId, companion.model);
      } catch (error) {
        if (chain.beforeHost) continue;
        throw error;
      }
      if (!alive() || signal.aborted) return;
      if (mentionChain) mentionChain.started++;
      this.followup(
        state,
        roomId,
        sourceId,
        "",
        auth,
        {
          companion,
          mentionChain,
          companionChain: { ...chain, remainingIds: chain.remainingIds.slice(index + 1) },
        },
        character.name,
      );
      return;
    }
    if (
      chain.beforeHost &&
      alive() &&
      !signal.aborted &&
      this.context.queue.mode(state) === "auto"
    ) {
      const auth = await this.context.credentials(roomId);
      if (!alive() || signal.aborted || this.context.queue.mode(state) !== "auto") return;
      const pending = this.context.queue.pendingMessages(state);
      if (!pending.some((item) => item.id === chain.beforeHost!.source.id)) return;
      this.followup(
        state,
        roomId,
        chain.beforeHost.source.id,
        this.context.queue.hostPrompt(
          state,
          this.context.queue.pendingTurns(state, pending),
          pending,
        ),
        auth,
        {
          consumePending: pending,
          companionChain: this.afterActionChain(state),
        },
      );
    }
  }

  followup(
    state: RoomState,
    roomId: string,
    sourceId: string,
    prompt: string,
    auth: { config: AiConfig },
    options: RunOptions,
    nickname = "主持人",
  ): AgentRun {
    const result = this.context.store.transaction(state, () => {
      const existing =
        options.submission && this.context.store.submissionRunResult(state, options.submission);
      if (existing) return { run: existing, created: false };
      if (!options.companion && options.consumePending?.length) {
        this.context.inputs.assertResolved(state);
        options.inputBatch = this.context.inputs.create(
          options.consumePending.map((item) => item.id),
          this.context.queue.pendingTurns(state, options.consumePending),
        );
        this.context.queue.consumePending(state, options.consumePending);
      }
      const next = this.context.store.saveRun(state, {
        id: randomUUID(),
        sequence: 0,
        revision: 0,
        anchorSequence: 0,
        roomId,
        senderId: options.companion?.id ?? "agent",
        nickname,
        companionId: options.companion?.id,
        ...(options.companion && !isDirectMention(options) ? { internal: true } : {}),
        createdAt: new Date().toISOString(),
        agentMessages: [],
        ...(options.inputBatch ? { inputBatch: options.inputBatch } : {}),
        attemptId: randomUUID(),
        status: "running",
      });
      if (options.inputBatch) this.context.inputs.save(state, next.id, options.inputBatch);
      if (options.submission) this.context.store.saveSubmission(state, options.submission, next.id);
      return { run: next, created: true };
    });
    if (result.created)
      this.start(state, result.run, prompt, auth, {
        ...options,
        requestId: options.requestId ?? sourceId,
      });
    return result.run;
  }
}
