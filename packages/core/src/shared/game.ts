import type { AssistantMessage, JsonObject } from "@earendil-works/pi-ai";
import { oc, eventIterator } from "@orpc/contract";
import { z } from "zod";

import { diceDataSchema } from "./dice";
import { identityIdSchema } from "./identity";
import { launchActionSchema } from "./launch";
import { movementIntentInputSchema, movementIntentSchema } from "./map";
import { mentionTargetSchema, mentionReplyLimitSchema } from "./mentions";
import { messageContentSchema } from "./public-message";
import { ROOM_PROTOCOL_VERSION, roomStateFrameSchema, type RoomLaunchState } from "./room-state";
import { routeAccess } from "./route-access";

export const playerSchema = z.object({
  id: identityIdSchema,
  nickname: z.string().trim().min(1).max(32),
});
export type Player = z.infer<typeof playerSchema>;
// 仅 agent 内容使用 pi 原生模型；玩家消息和房间属性仍由游戏业务定义。
const publicToolCallSchema = z.object({
  type: z.literal("toolCall"),
  id: z.string(),
  name: z.string(),
  arguments: z.custom<JsonObject>(
    (value) => typeof value === "object" && value !== null && !Array.isArray(value),
  ),
});
const publicAssistantObject = z.object({
  role: z.literal("assistant"),
  content: z.array(
    z.discriminatedUnion("type", [
      z.object({ type: z.literal("text"), text: z.string() }),
      publicToolCallSchema,
    ]),
  ),
  api: z.string(),
  provider: z.string(),
  model: z.string(),
  responseModel: z.string().optional(),
  responseId: z.string().optional(),
  usage: z.object({
    input: z.number(),
    output: z.number(),
    cacheRead: z.number(),
    cacheWrite: z.number(),
    totalTokens: z.number(),
    cacheWrite1h: z.number().optional(),
    reasoning: z.number().optional(),
    cost: z.object({
      input: z.number(),
      output: z.number(),
      cacheRead: z.number(),
      cacheWrite: z.number(),
      total: z.number(),
    }),
  }),
  stopReason: z.enum(["pending", "stop", "length", "toolUse", "error", "aborted", "deferred"]),
  timestamp: z.number(),
});
export const publicAssistantSchema = z
  .custom<AssistantMessage>()
  .transform((value): AssistantMessage => publicAssistantObject.parse(value) as AssistantMessage);
export const piMessageReferenceSchema = z.object({
  sessionId: z.string().min(1),
  beforeEntryId: z.string().min(1).nullable(),
  afterEntryId: z.string().min(1).nullable(),
});
export type PiMessageReference = z.infer<typeof piMessageReferenceSchema>;

const recordBase = z.object({
  id: z.string().uuid(),
  sequence: z.number().int(),
  roomId: z.string().uuid(),
  createdAt: z.string(),
  revision: z.number().int().nonnegative().default(0),
  error: z.string().optional(),
  replyToMessageId: z.string().uuid().optional(),
  runId: z.string().uuid().optional(),
});
export const publicMessageSchema = recordBase.extend({
  kind: z.literal("message"),
  status: z.literal("complete"),
  ...messageContentSchema.shape,
  sourceRunId: z.string().uuid().optional(),
  pendingAgent: z.boolean().optional(),
  movement: movementIntentSchema.optional(),
});
export type PublicMessage = z.infer<typeof publicMessageSchema>;
const messageBase = recordBase.extend({
  senderId: z.string(),
  nickname: z.string(),
  status: z.enum(["queued", "complete", "running", "cancelled", "failed", "interrupted"]),
});
const cardDataSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("ready"),
    players: z.array(
      z.object({
        id: identityIdSchema,
        nickname: z.string().min(1).max(32),
        confirmed: z.boolean(),
      }),
    ),
  }),
  z.object({
    type: z.literal("start"),
    options: z.array(
      z.object({
        id: z.string(),
        label: z.string(),
        detail: z.string().optional(),
      }),
    ),
    selectedId: z.string().optional(),
  }),
  z.object({
    type: z.literal("character"),
    playerId: identityIdSchema,
    selectedId: identityIdSchema.optional(),
    selectedLabel: z.string().optional(),
  }),
  z.object({
    type: z.literal("companions"),
    playerId: identityIdSchema,
    stage: z.enum(["prompt", "select", "complete"]),
    selected: z.array(z.object({ id: identityIdSchema, name: z.string() })).optional(),
  }),
]);
export type CardData = z.infer<typeof cardDataSchema>;
export const hostInputBatchSchema = z.object({
  id: z.string().uuid(),
  state: z.enum(["prepared", "received", "abandoned"]),
  sourceIds: z.array(z.string().uuid()).min(1),
  turns: z
    .array(
      z.object({
        playerId: identityIdSchema,
        characterName: z.string().optional(),
        text: z.string(),
        movement: z.string().optional(),
      }),
    )
    .min(1),
});

export const messageSchema = z.discriminatedUnion("kind", [
  messageBase.extend({ kind: z.literal("dice"), dice: diceDataSchema }),
  publicMessageSchema,
  messageBase.extend({ kind: z.literal("card"), card: cardDataSchema }),
  messageBase.extend({
    kind: z.literal("scripted"),
    text: z.string(),
    speakerPath: z.string().optional(),
    postKey: z.string().optional(),
  }),
]);
export type ChatMessage = z.infer<typeof messageSchema>;
export const agentRunSchema = messageBase.extend({
  attemptId: z.string().uuid().optional(),
  retryable: z.boolean().optional(),
  agentMessages: z.array(publicAssistantSchema),
  inputBatch: hostInputBatchSchema.pick({ id: true, state: true }).optional(),
  /** 原生 Pi 历史范围：(beforeEntryId, afterEntryId]。 */
  pi: piMessageReferenceSchema.optional(),
  modelInfo: z
    .object({
      provider: z.string(),
      model: z.string(),
      contextWindow: z.number().positive().optional(),
      contextTokens: z.number().nonnegative().optional(),
    })
    .optional(),
  /** 不进入玩家可见时间线：预写开场的初始化，或队友尚未决定开口的回合。沉默会一直保持此标记。 */
  internal: z.boolean().optional(),
  companionId: identityIdSchema.optional(),
  chatOnly: z.boolean().optional(),
  /** 创建或收尾时对应的最新时间线消息序号，用于失败/中断状态在聊天中的定位。 */
  anchorSequence: z.number().int().nonnegative().default(0),
});
export type AgentRun = z.infer<typeof agentRunSchema>;
export const streamingMessageSchema = z.object({
  id: z.string().uuid(),
  roomId: z.string().uuid(),
  runId: z.string().uuid(),
  sourceRunId: z.string().uuid(),
  author: messageContentSchema.shape.author,
  text: z.string(),
  intent: messageContentSchema.shape.intent,
  replyToMessageId: z.string().uuid().optional(),
  createdAt: z.string(),
});
export type StreamingMessage = z.infer<typeof streamingMessageSchema>;
const runLifecycleEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("usage"),
    messageIndex: z.number().int().nonnegative(),
    usage: publicAssistantObject.shape.usage,
  }),
  z.object({
    type: z.literal("message_start"),
    messageIndex: z.number().int().nonnegative(),
    message: publicAssistantSchema,
  }),
  z.object({
    type: z.literal("message_end"),
    messageIndex: z.number().int().nonnegative(),
    message: publicAssistantSchema,
  }),
]);
export const publicAgentEventSchema = z.discriminatedUnion("type", [
  ...runLifecycleEventSchema.options,
  z.object({
    type: z.literal("text_start"),
    messageIndex: z.number().int().nonnegative(),
    contentIndex: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal("text_delta"),
    messageIndex: z.number().int().nonnegative(),
    contentIndex: z.number().int().nonnegative(),
    delta: z.string(),
  }),
  z.object({
    type: z.literal("text_end"),
    messageIndex: z.number().int().nonnegative(),
    contentIndex: z.number().int().nonnegative(),
    content: z.string(),
  }),
  z.object({
    type: z.literal("toolcall_start"),
    messageIndex: z.number().int().nonnegative(),
    contentIndex: z.number().int().nonnegative(),
    toolCall: publicToolCallSchema,
  }),
  z.object({
    type: z.literal("toolcall_delta"),
    messageIndex: z.number().int().nonnegative(),
    contentIndex: z.number().int().nonnegative(),
    toolCall: publicToolCallSchema,
  }),
  z.object({
    type: z.literal("toolcall_end"),
    messageIndex: z.number().int().nonnegative(),
    contentIndex: z.number().int().nonnegative(),
    toolCall: publicToolCallSchema,
  }),
]);
export type PublicAgentEvent = z.infer<typeof publicAgentEventSchema>;
export const steeringEntrySchema = z.object({
  id: z.string().uuid(),
  playerId: identityIdSchema,
  nickname: z.string(),
  text: z.string().trim().min(1).max(4000),
  createdAt: z.string(),
  sequence: z.number().int(),
  state: z.enum(["pending", "manual", "claimed"]),
});
export type SteeringEntry = z.infer<typeof steeringEntrySchema>;
export const steeringSnapshotSchema = z.object({
  enabled: z.boolean(),
  revision: z.number().int().nonnegative(),
  entries: z.array(steeringEntrySchema),
});
export type SteeringSnapshot = z.infer<typeof steeringSnapshotSchema>;
export const submissionModeSchema = z.enum(["auto", "manual"]);
export type SubmissionMode = z.infer<typeof submissionModeSchema>;
export const submissionModeSnapshotSchema = z.object({
  mode: submissionModeSchema,
  revision: z.number().int().nonnegative().safe(),
});
export type SubmissionModeSnapshot = z.infer<typeof submissionModeSnapshotSchema>;
export const chatEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("message"), cursor: z.number().int(), message: messageSchema }),
  z.object({ type: z.literal("run"), cursor: z.number().int(), run: agentRunSchema }),
  z.object({
    type: z.literal("stream"),
    cursor: z.number().int(),
    sourceRunId: z.string().uuid(),
    /** stream 为 null 时，指定 draftId 只撤销该草稿，省略则清空该分段。 */
    draftId: z.string().uuid().optional(),
    stream: streamingMessageSchema.nullable(),
  }),
  z.object({
    type: z.literal("mode"),
    cursor: z.number().int(),
    snapshot: submissionModeSnapshotSchema,
  }),
  z.object({
    type: z.literal("steering"),
    cursor: z.number().int(),
    snapshot: steeringSnapshotSchema,
  }),
]);
export type ChatEvent = z.infer<typeof chatEventSchema>;
const roomDeliverySchema = z.object({
  id: z.string().uuid(),
  seq: z.number().int().positive().safe(),
});
const roomNotificationSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("state"), frame: roomStateFrameSchema, delivery: roomDeliverySchema }),
  z.object({ type: z.literal("chat"), event: chatEventSchema, delivery: roomDeliverySchema }),
]);
export type RoomNotification = z.infer<typeof roomNotificationSchema>;
const room = z.object({ roomId: z.string().uuid() });
const sendSchema = room
  .extend({
    clientMessageId: z.string().uuid(),
    text: z.string().trim().max(4000),
    chatOnly: z.boolean(),
    movement: movementIntentInputSchema.optional(),
  })
  .refine((input) => input.text || input.movement, { message: "消息不能为空", path: ["text"] });
export type SendInput = z.infer<typeof sendSchema>;
// 游戏契约逐个声明访问级别：成员可用的过程向远端开放，仅房主过程由宿主统一拒绝远端调用。
const memberRoute = oc.meta(routeAccess("remote"));
const hostRoute = oc.meta(routeAccess("host"));
export const gameContract = {
  room: {
    subscribe: memberRoute
      .input(
        room.extend({
          protocolVersion: z.literal(ROOM_PROTOCOL_VERSION),
          baselineVersion: z.string().regex(/^[a-f0-9]{64}$/),
          afterChatCursor: z.number().int().nonnegative().safe(),
          afterChatStreamId: z.string().uuid(),
        }),
      )
      .output(eventIterator(roomNotificationSchema, z.void())),
    acknowledge: memberRoute
      .input(
        room.extend({
          subscriptionId: z.string().uuid(),
          sequence: z.number().int().positive().safe(),
        }),
      )
      .output(z.void()),
  },
  launch: {
    get: memberRoute.input(room).output(z.custom<RoomLaunchState | null>()),
    advance: memberRoute.input(launchActionSchema).output(z.custom<RoomLaunchState | null>()),
    confirmReady: memberRoute.input(room.extend({ messageId: z.string().uuid() })).output(z.void()),
    chooseStart: hostRoute
      .input(room.extend({ messageId: z.string().uuid(), startId: z.string() }))
      .output(z.void()),
    open: hostRoute.input(room).output(z.void()),
  },
  dice: {
    roll: memberRoute.input(room.extend({ messageId: z.string().uuid() })).output(messageSchema),
  },
  chat: {
    mentionTargets: memberRoute.input(room).output(z.array(mentionTargetSchema)),
    setMentionReplyLimit: hostRoute
      .input(room.extend({ limit: mentionReplyLimitSchema }))
      .output(mentionReplyLimitSchema),
    get: memberRoute.input(room.extend({ messageId: z.string().uuid() })).output(messageSchema),
    getRun: memberRoute.input(room.extend({ runId: z.string().uuid() })).output(agentRunSchema),
    send: memberRoute.input(sendSchema).output(messageSchema),
    convertToChat: memberRoute
      .input(room.extend({ messageId: z.string().uuid() }))
      .output(messageSchema),
    setSubmissionMode: hostRoute
      .input(room.extend({ mode: submissionModeSchema }))
      .output(submissionModeSnapshotSchema),
    continue: hostRoute
      .input(room.extend({ clientRequestId: z.string().uuid() }))
      .output(agentRunSchema),
    resolveInput: hostRoute
      .input(
        room.extend({
          runId: z.string().uuid(),
          batchId: z.string().uuid(),
          action: z.enum(["retry", "abandon"]),
        }),
      )
      .output(agentRunSchema),
    retry: hostRoute
      .input(room.extend({ runId: z.string().uuid(), clientRequestId: z.string().uuid() }))
      .output(agentRunSchema),
    history: memberRoute
      .input(
        room.extend({
          beforeSequence: z.number().int().positive().optional(),
          limit: z.number().int().min(1).max(100).default(50),
        }),
      )
      .output(
        z.object({
          messages: z.array(messageSchema),
          runs: z.array(agentRunSchema),
          streams: z.array(streamingMessageSchema),
          cursor: z.number().int(),
          streamId: z.string().uuid(),
          hasMore: z.boolean(),
          submissionMode: submissionModeSnapshotSchema,
          pendingMessageIds: z.array(z.string().uuid()),
          steering: steeringSnapshotSchema,
          isHost: z.boolean(),
        }),
      ),
  },
  steering: {
    get: memberRoute
      .input(room)
      .output(z.object({ snapshot: steeringSnapshotSchema, isHost: z.boolean() })),
    enqueue: memberRoute
      .input(
        room.extend({
          clientRequestId: z.string().uuid(),
          text: z.string().trim().min(1).max(4000),
        }),
      )
      .output(steeringSnapshotSchema),
    remove: memberRoute
      .input(room.extend({ entryId: z.string().uuid() }))
      .output(steeringSnapshotSchema),
    setEnabled: hostRoute
      .input(room.extend({ enabled: z.boolean() }))
      .output(steeringSnapshotSchema),
    submit: hostRoute
      .input(room.extend({ clientRequestId: z.string().uuid(), interrupt: z.boolean() }))
      .output(steeringSnapshotSchema),
  },
  agent: {
    cancel: hostRoute.input(room.extend({ runId: z.string().uuid() })).output(z.void()),
  },
};

export const thinkingLevelSchema = z.enum([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);
export type ThinkingLevel = z.infer<typeof thinkingLevelSchema>;

export const aiConfigSchema = z.object({
  provider: z.string().trim().min(1),
  model: z.string().trim().min(1),
  thinkingLevel: thinkingLevelSchema.optional(),
  fast: z.boolean().optional(),
});
export type AiConfig = z.infer<typeof aiConfigSchema>;

export const availableAiModelSchema = aiConfigSchema
  .extend({
    name: z.string(),
    providerName: z.string(),
    supportsFast: z.boolean().optional(),
  })
  .strict();
export type AvailableAiModel = z.infer<typeof availableAiModelSchema>;

export const customAiApis = [
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "google-generative-ai",
] as const;
export interface AiProviderSettings {
  id: string;
  name: string;
  custom: boolean;
  hasKey: boolean;
  managed?: boolean;
  baseUrl?: string;
  api?: (typeof customAiApis)[number];
  model?: string;
  reasoning?: boolean;
}
export interface AiSettings {
  providers: AiProviderSettings[];
  defaultModel: AvailableAiModel | null;
}

export interface RoomAiSettings {
  selection: AvailableAiModel | null;
  ready: boolean;
}
