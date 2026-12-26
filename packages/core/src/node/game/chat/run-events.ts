import type { AssistantMessage } from "@earendil-works/pi-ai";

import { agentDetailSchema, type AgentDetail } from "../../../shared/agent-details";
import { publicAssistantSchema } from "../../../shared/game";
import type { AgentRun, PublicAgentEvent, PiMessageReference } from "../../../shared/game";
import type { MentionTarget } from "../../../shared/mentions";
import type { RunResources } from "./run-diagnostics";
import type { ChatStore } from "./store";
import { SubmitMessagePreview } from "./stream-preview";
import type { RoomState } from "./types";

export function createRunEventBuffer(
  store: ChatStore,
  state: RoomState,
  resources: RunResources,
  run: AgentRun,
  abort: AbortController,
  initializationOnly = false,
) {
  const preview = new SubmitMessagePreview(
    run,
    (stream) => {
      if (!abort.signal.aborted && !state.closed) store.publishStream(state, stream);
    },
    (sourceRunId) => store.clearStreams(state, sourceRunId),
  );
  let latest = run;
  let dirtyMessages: AssistantMessage[] | undefined;
  let dirtyAffectsRoomState = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let persistenceError: unknown;
  const toolIds = new Set<string>();
  let hasToolCall = false;

  const flush = () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
    if (!dirtyMessages) return;
    const agentMessages = dirtyMessages;
    const notify = dirtyAffectsRoomState ? "change" : "chat";
    dirtyMessages = undefined;
    dirtyAffectsRoomState = false;
    latest = store.transaction(
      state,
      () => store.saveRun(state, { ...latest, agentMessages }),
      undefined,
      { notify },
    );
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
    claimMessage: (operationId: string) => preview.claim(operationId),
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
    event: (raw: PublicAgentEvent, targets: readonly MentionTarget[]) => {
      if (abort.signal.aborted) return;
      if (
        raw.type === "toolcall_start" ||
        raw.type === "toolcall_delta" ||
        raw.type === "toolcall_end"
      ) {
        if (raw.type !== "toolcall_delta") markToolCall();
        if (!initializationOnly && !state.closed && raw.toolCall.name === "submit_message")
          preview.handle(raw, targets);
        return;
      }
      if (raw.type !== "message_start" && raw.type !== "message_end" && raw.type !== "usage")
        return;
      const messages = dirtyMessages ? [...dirtyMessages] : [...latest.agentMessages];
      if (raw.type === "message_start") {
        const sanitized = publicAssistantSchema.parse({ ...raw.message, content: [] });
        messages[raw.messageIndex] = sanitized;
        dirtyAffectsRoomState = true;
      } else if (raw.type === "usage") {
        const current = messages[raw.messageIndex];
        if (!current) return;
        messages[raw.messageIndex] = { ...current, usage: structuredClone(raw.usage) };
        dirtyAffectsRoomState = true;
      } else {
        const sanitized = publicAssistantSchema.parse({ ...raw.message, content: [] });
        messages[raw.messageIndex] = sanitized;
      }
      dirtyMessages = messages;
      if (raw.type === "message_end") flush();
      else schedule();
    },
    close: () => {
      if (timer) clearTimeout(timer);
      preview.clear();
    },
    hasToolCall: () => hasToolCall,
  };
}
