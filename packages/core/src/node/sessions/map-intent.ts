import { defaultLocationVisibleField, locationVisibleField } from "@jointarp/module/map";
import {
  explorationGrid,
  firstKnownBlocked,
  isExplored,
  measurePath,
  round,
  wallSegments,
} from "@jointarp/module/map-geometry";
import { parseGameDocumentContent } from "@jointarp/module/node/game-state-validation";

import type { MovementIntent, MovementIntentInput } from "../../shared/map";
import type { SessionDatabase } from "../storage/session-database";
import { storedTypes } from "./character-db";
import { frozenModule } from "./frozen-module";
import { recordForPath } from "./game-document-source";
import { readOverlayDocument } from "./game-overlay";
import { explorationBits, partyIndex } from "./map-space";
import { readMapState } from "./map-state";
import { gameDirectoryForDatabase } from "./session-paths";

export function locationFieldVisible(
  db: SessionDatabase,
  identity: string,
  field = defaultLocationVisibleField,
): boolean {
  const record = recordForPath(db, identity);
  if (!record) return false;
  const type = storedTypes(db).find((item) => item.id === record.typeId);
  if (!type) return false;
  const content = parseGameDocumentContent(
    type,
    readOverlayDocument(gameDirectoryForDatabase(db), record.path, type),
    record.path,
  );
  return content[field] === true;
}

export function isLocationVisible(
  db: SessionDatabase,
  location: { readonly document?: string; readonly visibleField?: string },
): boolean {
  return (
    !location.document ||
    locationFieldVisible(db, location.document, locationVisibleField(location))
  );
}

/** 校验玩家为本人角色提交的移动意图，并按当前标记位置记录起点与预估距离。 */
export function prepareMovement(
  db: SessionDatabase,
  playerId: string,
  input: MovementIntentInput,
): MovementIntent {
  const map = frozenModule(db).maps.find((item) => item.id === input.map);
  const state = readMapState(db);
  const room = map && state.maps[map.id];
  if (!map || !room?.known) throw new Error("地图不存在或队伍尚未到达");
  const token = state.tokens[input.token];
  if (!token || token.map !== map.id) throw new Error("该标记不在这张地图上");
  if (!token.document || partyIndex(db).get(token.document) !== playerId)
    throw new Error("只能为自己的角色提交移动意图");
  if (map.config.type === "overview") {
    if (!("location" in input)) throw new Error("概览地图只能前往固定地点");
    const location = map.config.locations.find(
      (item) => item.id === input.location || item.name === input.location,
    );
    if (!location) throw new Error(`地图「${map.config.name}」没有地点「${input.location}」`);
    if (!isLocationVisible(db, location))
      throw new Error(`地图「${map.config.name}」没有可见地点「${input.location}」`);
    return {
      ...input,
      location: location.id,
      locationName: location.name,
      from: token.at,
      length: null,
      unit: map.config.grid.unit,
      explore: false,
    };
  }
  if (!("waypoints" in input)) throw new Error("场景地图需要至少一个移动路点");
  for (const [x, y] of input.waypoints)
    if (x < 0 || y < 0 || x > map.config.width || y > map.config.height)
      throw new Error("路点超出地图范围");
  const path = [token.at, ...input.waypoints];
  // 玩家只知道已揭示的门；未揭示的秘门与墙一样不能穿过，关闭的门交给主持裁定。
  const walls = [
    ...wallSegments(map.config),
    ...map.config.doors
      .filter((door) => !room.doors[door.id]?.revealed)
      .map((door) => ({ a: door.from, b: door.to })),
  ];
  const bits = explorationBits(map, room);
  const grid = explorationGrid(map.config);
  if (firstKnownBlocked(path, walls, bits, grid)) throw new Error("移动路线不能穿过墙");
  const explore = !isExplored(bits, grid, path.at(-1)!);
  return {
    ...input,
    from: token.at,
    length: explore ? null : round(measurePath(map.config.grid, path).total),
    unit: map.config.grid.unit,
    explore,
  };
}
