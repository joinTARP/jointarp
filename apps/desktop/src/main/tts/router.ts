import { identityIdSchema } from "@jointarp/core/shared/identity";
import { eventIterator } from "@orpc/contract";
import { ORPCError } from "@orpc/server";
import { ttsVoiceOverrideSchema, ttsChunkSchema, ttsSynthesizeSchema } from "@shared/tts";
import { z } from "zod";

import { AppConfigError } from "../config/app-config";
import { hostProcedure, localProcedure } from "../desktop-rpc-context";
import { TtsError } from "./provider";

async function ttsOperation<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof AppConfigError) throw error;
    throw new ORPCError("INTERNAL_SERVER_ERROR", {
      message: error instanceof TtsError ? error.message : "语音操作没有完成，请稍后重试。",
    });
  }
}

// 房间语音设置只在房主本机读写；连接、目录与合成属于本机能力。
export const ttsRouter = {
  roomSettings: hostProcedure
    .input(z.object({ roomId: z.string().uuid() }))
    .handler(({ context, input }) => ttsOperation(() => context.tts.roomSettings(input.roomId))),
  saveRoomSettings: hostProcedure
    .input(z.object({ roomId: z.string().uuid(), enabled: z.boolean() }))
    .handler(({ context, input }) =>
      ttsOperation(() => context.tts.saveRoomSettings(input.roomId, input.enabled)),
    ),
  voiceSettings: hostProcedure
    .input(z.object({ roomId: z.string().uuid(), companionId: identityIdSchema }))
    .handler(({ context, input }) =>
      ttsOperation(() => context.tts.voiceSettings(input.roomId, input.companionId)),
    ),
  hostVoiceSettings: hostProcedure
    .input(z.object({ roomId: z.string().uuid() }))
    .handler(({ context, input }) =>
      ttsOperation(() => context.tts.hostVoiceSettings(input.roomId)),
    ),
  saveHostVoice: hostProcedure
    .input(
      z.object({
        roomId: z.string().uuid(),
        voice: ttsVoiceOverrideSchema.nullable(),
      }),
    )
    .handler(({ context, input }) =>
      ttsOperation(() => context.tts.saveHostVoice(input.roomId, input.voice)),
    ),
  catalog: localProcedure.handler(({ context }) => context.tts.catalog()),
  automatic: hostProcedure
    .input(z.object({ roomId: z.string().uuid(), enabled: z.boolean() }))
    .handler(({ context, input }) =>
      ttsOperation(() => context.tts.setRoomAutomatic(input.roomId, input.enabled)),
    ),
  connections: localProcedure.handler(({ context }) =>
    ttsOperation(() => context.tts.connections()),
  ),
  connect: localProcedure
    .input(z.object({ provider: z.string().min(1), apiKey: z.string().trim().min(1).max(4096) }))
    .handler(({ context, input }) =>
      ttsOperation(() => context.tts.connect(input.provider, input.apiKey)),
    ),
  disconnect: localProcedure
    .input(z.object({ provider: z.string().min(1) }))
    .handler(({ context, input }) => ttsOperation(() => context.tts.disconnect(input.provider))),
  stream: localProcedure
    .input(ttsSynthesizeSchema)
    .output(eventIterator(ttsChunkSchema))
    .handler(async function* ({ context, input, signal }) {
      try {
        yield* context.tts.stream(input.text, input.speaker, signal, input.preview);
      } catch (error) {
        throw new ORPCError("INTERNAL_SERVER_ERROR", {
          message: error instanceof TtsError ? error.message : "语音流已中断，请重试。",
        });
      }
    }),
  synthesize: localProcedure
    .input(ttsSynthesizeSchema)
    .handler(({ context, input, signal }) =>
      ttsOperation(() => context.tts.synthesize(input.text, input.speaker, signal, input.preview)),
    ),
};
