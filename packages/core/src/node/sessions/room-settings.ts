import { join } from "node:path";

import type { z } from "zod";

import { resolveCompanionRoleplay } from "../../shared/companion-roleplay";
import {
  gameDefaultsSchema,
  roomSettingsSchema,
  snapshotGameDefaults,
  patchGameDefaults,
  roomConfiguration,
  type GameDefaultsPatch,
  type RoomSettings,
} from "../../shared/game-defaults";
import { resolveHostSystemPrompt } from "../../shared/host-system-prompt";
import { assertRegularFile } from "../storage/regular-file";
import { structuredFile } from "../storage/structured-file";
export type { RoomSettings } from "../../shared/game-defaults";

function settingsFile(directory: string) {
  return structuredFile(join(directory, "settings.json"), {
    validate: (value) => roomSettingsSchema.parse(value),
    fileMode: 0o600,
  });
}

const settingsCache = new Map<string, { stamp: string; value: RoomSettings }>();
const MAX_CACHED_SETTINGS = 32;

function statStamp(stat: {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}) {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

function cacheSettings(directory: string, stamp: string, value: RoomSettings) {
  settingsCache.delete(directory);
  settingsCache.set(directory, { stamp, value: structuredClone(value) });
  while (settingsCache.size > MAX_CACHED_SETTINGS) {
    settingsCache.delete(settingsCache.keys().next().value!);
  }
}

export function forgetRoomSettingsCache(directory: string): void {
  settingsCache.delete(directory);
}

/** 仅在尚未发布的冒险 staging 目录初始化。 */
export function initializeRoomSettings(
  directory: string,
  defaults: z.input<typeof gameDefaultsSchema> = {},
): void {
  const value = snapshotGameDefaults(defaults);
  settingsFile(directory).writeSync(value);
  const path = join(directory, "settings.json");
  cacheSettings(directory, statStamp(assertRegularFile(path)), value);
}

export function readRoomSettings(directory: string): RoomSettings {
  const path = join(directory, "settings.json");
  const stamp = statStamp(assertRegularFile(path));
  const cached = settingsCache.get(directory);
  if (cached && cached.stamp === stamp) return structuredClone(cached.value);
  const value = settingsFile(directory).readSync();
  cacheSettings(directory, stamp, value);
  return structuredClone(value);
}

export function updateRoomSettings(
  directory: string,
  change: (settings: RoomSettings) => RoomSettings,
): RoomSettings {
  const path = join(directory, "settings.json");
  assertRegularFile(path);
  const written = settingsFile(directory).updateSync((current) => {
    const next = change(current);
    return {
      ...next,
      chat: {
        ...next.chat,
        submissionModeRevision:
          current.chat.submissionModeRevision +
          Number(next.chat.submissionMode !== current.chat.submissionMode),
      },
    };
  });
  cacheSettings(directory, statStamp(assertRegularFile(path)), written);
  return structuredClone(written);
}

/** 房间更新保留主持声音覆盖，应用默认值永远不参与已有冒险的读取。 */
export function patchRoomSettings(directory: string, patch: GameDefaultsPatch): RoomSettings {
  return updateRoomSettings(directory, (current) => {
    const updated = patchGameDefaults(roomConfiguration(current), patch);
    return {
      ...updated,
      chat: { ...updated.chat, submissionModeRevision: current.chat.submissionModeRevision },
      hostSystemPrompt: resolveHostSystemPrompt(updated.hostSystemPrompt),
      companionRoleplayPrompt: resolveCompanionRoleplay(updated.companionRoleplayPrompt),
      tts: { ...updated.tts, host: current.tts.host },
    };
  });
}
