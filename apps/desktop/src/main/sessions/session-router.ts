import {
  bindModuleSource,
  checkModuleUpdate,
  readModuleSource,
} from "@jointarp/core/node/sessions/module-sync";
import { roomDisplaySettings } from "@jointarp/core/node/sessions/room-display-settings";
import { readRoomSettings, patchRoomSettings } from "@jointarp/core/node/sessions/room-settings";
import { roomDirectory, createSession } from "@jointarp/core/node/sessions/session-store";
import {
  compactionRoleSchema,
  compactionSettingsSchema,
} from "@jointarp/core/shared/compaction-settings";
import { companionInputSchema } from "@jointarp/core/shared/companion";
import { companionInitiativeSchema } from "@jointarp/core/shared/companion-initiative";
import { thinkingLevelSchema } from "@jointarp/core/shared/game";
import { roomConfigurationPatchSchema } from "@jointarp/core/shared/game-defaults";
import { identityIdSchema } from "@jointarp/core/shared/identity";
import { ORPCError } from "@orpc/server";
import { ttsVoiceOverrideSchema } from "@shared/tts";
import { z } from "zod";

import { assertAbsolutePath } from "../config/app-config";
import { hostProcedure, localProcedure, remoteProcedure } from "../desktop-rpc-context";
import { resolveModuleRoot } from "../modules/module-root";
import { showPathPicker, type PathPickerOptions } from "../native-dialog";
import {
  listLocalSessions,
  loadLocalSession,
  loadLocalSessionModuleResources,
} from "./local-room-resources";
import { roomNotesRouter } from "./room-notes-router";

const moduleProcedure = hostProcedure.use(async ({ next }) => {
  try {
    return await next();
  } catch (error) {
    if (error instanceof ORPCError) throw error;
    throw new ORPCError("PRECONDITION_FAILED", {
      message: error instanceof Error ? error.message : "无法同步模组，请重试",
    });
  }
});

// 成员可读的展示设置等按 `roomId` 转发到房主；其余房间配置与生命周期仅房主本机可用。
export const sessionRouter = {
  settings: {
    get: hostProcedure
      .input(z.object({ roomId: z.string().uuid() }))
      .handler(({ context, input }) =>
        readRoomSettings(roomDirectory(context.sessionsRoot, input.roomId)),
      ),
    update: hostProcedure
      .input(z.object({ roomId: z.string().uuid(), patch: roomConfigurationPatchSchema }))
      .handler(({ context, input }) =>
        patchRoomSettings(roomDirectory(context.sessionsRoot, input.roomId), input.patch),
      ),
  },
  module: {
    source: moduleProcedure
      .input(z.object({ roomId: z.string().uuid() }))
      .handler(({ context, input }) => readModuleSource(context.sessionsRoot, input.roomId)),
    selectSource: moduleProcedure
      .input(z.object({ roomId: z.string().uuid() }))
      .handler(async ({ context, input }) => {
        const options: PathPickerOptions = {
          title: "选择同步模组来源",
          properties: ["openDirectory"],
        };
        const selection = await showPathPicker(options);
        if (selection.canceled || !selection.filePaths[0]) return null;
        const path = await resolveModuleRoot(selection.filePaths[0]);
        return bindModuleSource(context.sessionsRoot, input.roomId, path);
      }),
    checkUpdate: moduleProcedure
      .input(z.object({ roomId: z.string().uuid() }))
      .handler(({ context, input }) => checkModuleUpdate(context.sessionsRoot, input.roomId)),
    sync: moduleProcedure
      .input(z.object({ roomId: z.string().uuid() }))
      .handler(({ context, input }) => context.chat.syncModule(input.roomId)),
    // 完整资源含主持资料，只供本机；访客由转发层改走本地模组同步，房主只向远端发布访客资源。
    resources: localProcedure
      .input(z.object({ roomId: z.string().uuid() }))
      .handler(({ context, input }) =>
        loadLocalSessionModuleResources(context.sessionsRoot, input.roomId),
      ),
  },
  companion: {
    relay: hostProcedure
      .input(z.object({ roomId: z.string().uuid(), playerId: identityIdSchema }))
      .handler(({ context, input }) =>
        context.chat.setMemberRelay(input.roomId, input.playerId, true),
      ),
    reclaim: remoteProcedure
      .input(z.object({ roomId: z.string().uuid() }))
      .handler(({ context, input }) =>
        context.chat.setMemberRelay(input.roomId, context.player.id, false),
      ),

    select: hostProcedure
      .input(
        z.object({
          roomId: z.string().uuid(),
          characterId: identityIdSchema,
          id: identityIdSchema.optional(),
        }),
      )
      .handler(({ context, input }) =>
        context.chat.selectCompanion(input.roomId, input.characterId, input.id),
      ),
    get: remoteProcedure
      .input(z.object({ roomId: z.string().uuid() }))
      .handler(async ({ context, input }) => {
        const settings = await context.chat.companionSettings(input.roomId);
        // 扮演指令可能来自模组为 AI 队友预设的主持资料，只给房主；界面不展示该字段。
        return {
          ...settings,
          seats: settings.seats.map((seat) => {
            if (!seat.companion || context.isHost === true) return seat;
            const { personality: _personality, ...companion } = seat.companion;
            return { ...seat, companion };
          }),
        };
      }),
    save: hostProcedure
      .input(
        z.object({
          roomId: z.string().uuid(),
          id: identityIdSchema,
          companion: companionInputSchema.nullable(),
        }),
      )
      .handler(({ context, input }) =>
        context.chat.saveCompanion(input.roomId, input.id, input.companion, context.player),
      ),
    setModel: hostProcedure
      .input(
        z.object({
          roomId: z.string().uuid(),
          id: identityIdSchema,
          provider: z.string().min(1),
          model: z.string().trim().min(1),
          thinkingLevel: thinkingLevelSchema.optional(),
          fast: z.boolean().optional(),
        }),
      )
      .handler(async ({ context, input }) => {
        const model = await context.roomAi.resolve(
          input.provider,
          input.model,
          input.thinkingLevel,
          input.fast,
        );
        return context.chat.setCompanionModel(input.roomId, input.id, model);
      }),
    clearModel: hostProcedure
      .input(z.object({ roomId: z.string().uuid(), id: identityIdSchema }))
      .handler(({ context, input }) =>
        context.chat.setCompanionModel(input.roomId, input.id, null),
      ),
    setVoice: hostProcedure
      .input(
        z.object({
          roomId: z.string().uuid(),
          id: identityIdSchema,
          voice: ttsVoiceOverrideSchema.nullable(),
        }),
      )
      .handler(({ context, input }) =>
        context.chat.setCompanionVoice(input.roomId, input.id, input.voice),
      ),
    setDocumentAccess: hostProcedure
      .input(z.object({ roomId: z.string().uuid(), id: identityIdSchema, enabled: z.boolean() }))
      .handler(({ context, input }) =>
        context.chat.setCompanionDocumentAccess(input.roomId, input.id, input.enabled),
      ),
    setInitiative: hostProcedure
      .input(
        z.object({
          roomId: z.string().uuid(),
          id: identityIdSchema,
          initiative: companionInitiativeSchema,
        }),
      )
      .handler(({ context, input }) =>
        context.chat.setCompanionInitiative(input.roomId, input.id, input.initiative),
      ),
  },
  display: {
    get: remoteProcedure
      .input(z.object({ roomId: z.string().uuid() }))
      .handler(({ context, input }) => roomDisplaySettings(context.sessionsRoot, input.roomId)),
    save: hostProcedure
      .input(
        z.object({
          roomId: z.string().uuid(),
          showReasoning: z.boolean().optional(),
          showAllDocuments: z.boolean().optional(),
        }),
      )
      .handler(({ context, input }) =>
        roomDisplaySettings(context.sessionsRoot, input.roomId, {
          showReasoning: input.showReasoning,
          showAllDocuments: input.showAllDocuments,
        }),
      ),
  },
  details: remoteProcedure
    .input(z.object({ roomId: z.string().uuid(), messageId: z.string().uuid() }))
    .handler(async ({ context, input }) => {
      // 推理与执行细节可能引用主持资料，只对房主本机开放；访客一律得到空列表，界面不显示入口。
      if (context.isHost !== true) return [];
      const settings = await roomDisplaySettings(context.sessionsRoot, input.roomId);
      return settings.showReasoning ? context.chat.details(input.roomId, input.messageId) : [];
    }),
  notes: roomNotesRouter,
  ai: {
    context: hostProcedure
      .input(z.object({ roomId: z.string().uuid(), companionId: identityIdSchema.optional() }))
      .handler(({ context, input }) => context.chat.context(input.roomId, input.companionId)),
    compact: hostProcedure
      .input(z.object({ roomId: z.string().uuid(), companionId: identityIdSchema.optional() }))
      .handler(({ context, input }) => context.chat.compact(input.roomId, input.companionId)),
    compaction: hostProcedure
      .input(z.object({ roomId: z.string().uuid() }))
      .handler(({ context, input }) => context.roomAi.compaction(input.roomId)),
    saveCompaction: hostProcedure
      .input(
        z.object({
          roomId: z.string().uuid(),
          role: compactionRoleSchema,
          settings: compactionSettingsSchema,
        }),
      )
      .handler(({ context, input }) =>
        context.roomAi.saveCompaction(input.roomId, input.role, input.settings),
      ),
    get: remoteProcedure
      .input(z.object({ roomId: z.string().uuid() }))
      .handler(({ context, input }) => context.roomAi.get(input.roomId)),
    select: hostProcedure
      .input(
        z.object({
          roomId: z.string().uuid(),
          provider: z.string().min(1),
          model: z.string().trim().min(1),
          thinkingLevel: thinkingLevelSchema.optional(),
          fast: z.boolean().optional(),
        }),
      )
      .handler(({ context, input }) =>
        context.roomAi.select(
          input.roomId,
          input.provider,
          input.model,
          input.thinkingLevel,
          input.fast,
        ),
      ),
  },
  list: localProcedure.handler(({ context }) => listLocalSessions(context.sessionsRoot)),
  create: localProcedure
    .input(z.object({ modulePath: z.string().min(1), name: z.string().trim().min(1).max(80) }))
    .handler(async ({ context, input }) =>
      createSession(
        context.sessionsRoot,
        assertAbsolutePath(input.modulePath),
        input.name,
        await context.gameSettings.defaults(),
      ),
    ),
  end: hostProcedure
    .input(z.object({ roomId: z.string().uuid() }))
    .handler(({ context, input }) => context.sessionLifecycle.end(input.roomId)),
  reopen: hostProcedure
    .input(z.object({ roomId: z.string().uuid() }))
    .handler(({ context, input }) => context.sessionLifecycle.reopen(input.roomId)),
  remove: hostProcedure
    .input(z.object({ roomId: z.string().uuid() }))
    .handler(({ context, input }) => context.sessionLifecycle.remove(input.roomId)),
  load: hostProcedure
    .input(z.object({ roomId: z.string().uuid() }))
    .handler(({ context, input }) => loadLocalSession(context.sessionsRoot, input.roomId)),
};
