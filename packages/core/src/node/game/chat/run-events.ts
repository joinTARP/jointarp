import { agentDetailSchema, type AgentDetail } from "../../../shared/agent-details";
import { runEventSchema } from "../../../shared/game";
import type {
  AgentRun,
  RunEvent,
  PublicAgentEvent,
  PiMessageReference,
} from "../../../shared/game";
import type { RunResources } from "./run-diagnostics";
import type { ChatStore } from "./store";
import type { RoomState } from "./types";

type SubmitToolCallEvent = Extract<
  PublicAgentEvent,
  { type: "toolcall_start" | "toolcall_delta" | "toolcall_end" }
>;

export function createRunEventBuffer(
  store: ChatStore,
  state: RoomState,
  resources: RunResources,
  run: AgentRun,
  abort: AbortController,
  onSubmitStream?: (event: SubmitToolCallEvent) => void,
) {
  let latest = run;
  let pendingEvents: RunEvent[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let persistenceError: unknown;
  const toolIds = new Set<string>();
  let hasToolCall = false;
  const flush = () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
    if (pendingEvents.length) {
      const events = pendingEvents;
      latest = store.appendAgentEvents(state, latest, events);
      pendingEvents = [];
    }
  };
  const schedule = () => {
    if (timer) return;
    timer = setTimeout(() => {
      try {
        flush();
      } catch (error) {
        persistenceError = error;
        abort.abort();
      }
    }, 100);
  };
  const update = (change: Partial<AgentRun>) => {
    try {
      flush();
      const next: AgentRun = { ...latest, ...change };
      latest = store.transaction(state, () => store.saveRun(state, next));
    } catch (error) {
      persistenceError = error;
      abort.abort();
      throw error;
    }
  };
  const markToolCall = () => {
    if (hasToolCall) return;
    if (!latest.companionId) update({ retryable: false });
    hasToolCall = true;
  };
  return {
    reload: () => {
      flush();
      latest = store.run(state, latest.id);
    },
    history: (pi: PiMessageReference) => update({ pi }),
    model: (provider: string, model: string, contextWindow?: number) =>
      update({
        modelInfo: {
          ...latest.modelInfo,
          provider,
          model,
          ...(contextWindow !== undefined ? { contextWindow } : {}),
        },
      }),
    contextTokens: (provider: string, model: string, contextTokens: number) =>
      update({
        modelInfo: {
          ...latest.modelInfo,
          provider,
          model,
          contextTokens,
        },
      }),
    flush,
    latest: () => latest,
    error: () => persistenceError,
    markToolCall,
    detail: (raw: AgentDetail) => {
      const detail = agentDetailSchema.parse(raw);
      const firstTool = detail.kind === "tool" && !toolIds.has(detail.id);
      resources.liveDetails.set(run.id, detail);
      if (firstTool) {
        markToolCall();
        toolIds.add(detail.id);
        resources.metrics.recordTool(run.id);
      }
      if (firstTool) state.events.emit("change");
    },
    event: (raw: PublicAgentEvent) => {
      if (abort.signal.aborted) return;
      if (
        raw.type === "toolcall_start" ||
        raw.type === "toolcall_delta" ||
        raw.type === "toolcall_end"
      ) {
        if (raw.type !== "toolcall_delta") markToolCall();
        if (raw.toolCall.name === "submit_message") onSubmitStream?.(raw);
        return;
      }
      if (raw.type !== "message_start" && raw.type !== "message_end" && raw.type !== "usage")
        return;
      const event = runEventSchema.parse(
        raw.type === "usage" ? raw : { ...raw, message: { ...raw.message, content: [] } },
      );
      if (event.type === "usage") {
        pendingEvents = pendingEvents.filter(
          (pending) => pending.type !== "usage" || pending.messageIndex !== event.messageIndex,
        );
      }
      pendingEvents.push(event);
      if (event.type === "message_end") flush();
      else schedule();
    },
    close: () => {
      if (timer) clearTimeout(timer);
    },
    hasToolCall: () => hasToolCall,
  };
}
