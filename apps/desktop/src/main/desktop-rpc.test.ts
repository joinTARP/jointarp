import { expect, mock, test } from "bun:test";
import { randomUUID } from "node:crypto";

import { roomDisplaySettings } from "@jointarp/core/node/sessions/room-display-settings";
import { createSession } from "@jointarp/core/node/sessions/session-store";
import { declaredRouteAccess, type RouteAccess } from "@jointarp/core/shared/route-access";
import { createTestModule } from "@jointarp/module/testing/test-module";
import { createRouterClient, Procedure, type AnyProcedure } from "@orpc/server";

import type { DesktopRpcContext } from "./desktop-rpc-context";

// 只读取路由声明，不启动原生窗口与对话框。
mock.module("electrobun/main", () => ({
  BrowserWindow: class {},
  BuildConfig: {},
  Screen: {},
  Utils: {},
}));
const { desktopRouter } = await import("./desktop-rpc");

function procedures(router: object, path: string[] = []): Array<[string, AnyProcedure]> {
  return Object.entries(router).flatMap(([key, value]) =>
    value instanceof Procedure
      ? [[[...path, key].join("."), value] as [string, AnyProcedure]]
      : procedures(value as object, [...path, key]),
  );
}

test("桌面路由逐个声明访问级别，远端可用与仅房主清单固定，防止无意扩大远端权限", () => {
  const entries = procedures(desktopRouter);
  expect(entries.length).toBeGreaterThan(100);
  expect(
    entries.filter(([, procedure]) => !declaredRouteAccess(procedure)).map(([name]) => name),
  ).toEqual([]);
  const names = (access: RouteAccess) =>
    entries
      .filter(([, procedure]) => declaredRouteAccess(procedure) === access)
      .map(([name]) => name)
      .sort();
  expect(names("remote")).toEqual(REMOTE_ROUTES);
  expect(names("host")).toEqual(HOST_ROUTES);
});

// 修改以下清单即改变远端权限：远端可用的过程由房主对已审批成员开放，仅房主过程对远端一律拒绝。
// `sessions.module.resources` 含主持资料，仅本机可用；访客改由转发层同步房主发布的访客资源。
const REMOTE_ROUTES = [
  "game.chat.convertToChat",
  "game.chat.get",
  "game.chat.getRun",
  "game.chat.history",
  "game.chat.mentionTargets",
  "game.chat.send",
  "game.dice.roll",
  "game.launch.advance",
  "game.launch.confirmReady",
  "game.launch.get",
  "game.room.acknowledge",
  "game.room.subscribe",
  "game.steering.enqueue",
  "game.steering.get",
  "game.steering.remove",
  "sessions.ai.get",
  "sessions.companion.get",
  "sessions.companion.reclaim",
  "sessions.details",
  "sessions.display.get",
  "sessions.notes.get",
  "sessions.notes.save",
];
const HOST_ROUTES = [
  "game.agent.cancel",
  "game.chat.continue",
  "game.chat.resolveInput",
  "game.chat.retry",
  "game.chat.setMentionReplyLimit",
  "game.chat.setSubmissionMode",
  "game.launch.chooseStart",
  "game.launch.open",
  "game.steering.setEnabled",
  "game.steering.submit",
  "lan.removeMember",
  "sessions.ai.compact",
  "sessions.ai.compaction",
  "sessions.ai.context",
  "sessions.ai.saveCompaction",
  "sessions.ai.select",
  "sessions.companion.clearModel",
  "sessions.companion.relay",
  "sessions.companion.save",
  "sessions.companion.select",
  "sessions.companion.setDocumentAccess",
  "sessions.companion.setInitiative",
  "sessions.companion.setModel",
  "sessions.companion.setVoice",
  "sessions.display.save",
  "sessions.end",
  "sessions.load",
  "sessions.module.checkUpdate",
  "sessions.module.selectSource",
  "sessions.module.source",
  "sessions.module.sync",
  "sessions.remove",
  "sessions.reopen",
  "sessions.settings.get",
  "sessions.settings.update",
  "tts.automatic",
  "tts.hostVoiceSettings",
  "tts.roomSettings",
  "tts.saveHostVoice",
  "tts.saveRoomSettings",
  "tts.voiceSettings",
];

test("推理细节与队友扮演指令只给房主本机，远端访客即使房间开启显示也拿不到", async () => {
  const fixture = await createTestModule();
  try {
    const room = await createSession(fixture.sessions, fixture.modulePath, "推理细节");
    await roomDisplaySettings(fixture.sessions, room.id, { showReasoning: true });
    const detail = {
      id: "detail",
      kind: "thinking" as const,
      text: "主持思考：密匣里藏着钥匙",
      status: "complete" as const,
    };
    const companion = { id: "seat", characterId: "c", personality: "AI_PRESET_SECRET" };
    const context = (isHost: boolean) =>
      ({
        sessionsRoot: fixture.sessions,
        player: { id: randomUUID(), nickname: "玩家" },
        chat: {
          details: async () => [detail],
          companionSettings: async () => ({ members: [], characters: [], seats: [{ companion }] }),
        },
        isHost,
      }) as unknown as DesktopRpcContext;
    const details = (isHost: boolean) =>
      createRouterClient(desktopRouter.sessions.details, { context: context(isHost) })({
        roomId: room.id,
        messageId: randomUUID(),
      });
    expect(await details(true)).toEqual([detail]);
    expect(await details(false)).toEqual([]);
    const companions = (isHost: boolean) =>
      createRouterClient(desktopRouter.sessions.companion.get, { context: context(isHost) })({
        roomId: room.id,
      });
    expect(JSON.stringify(await companions(true))).toContain("AI_PRESET_SECRET");
    expect(JSON.stringify(await companions(false))).not.toContain("AI_PRESET_SECRET");
  } finally {
    await fixture.cleanup();
  }
});
