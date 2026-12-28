import type {
  MapLocationView,
  MapResource,
  MapTokenView,
  MapView,
} from "@jointarp/core/shared/map";
import { documentIdentity } from "@jointarp/module/document-path";
import type { MapPoint } from "@jointarp/module/map";
import {
  decodeExploration,
  explorationGrid,
  firstKnownBlocked,
  isExplored,
  measurePath,
  polylineSegments,
  round,
  type Segment,
} from "@jointarp/module/map-geometry";
import { useSyncExternalStore } from "react";

import { desktopRpc } from "../../desktop-rpc";
import { localRoomModuleLoader } from "../sessions/local-room-module";
import { roomConnection } from "../sessions/room-connection";
import { roomEntitiesDocuments, useRoomReplicaSelector } from "../sessions/use-room-state";
import type { MovementPlan } from "./map-ui";

export interface RoomMap {
  readonly resource: MapResource;
  readonly view: MapView;
}

/** 标记关联资料上的头像；没有头像时用封面。 */
export interface TokenPortrait {
  readonly path: string;
  readonly avatar?: string;
  readonly image?: string;
}

/** 队伍已知的地图与当前投影；静态资料来自冻结模组，动态部分来自房间同步。 */
export function useRoomMaps(roomId: string) {
  const connection = roomConnection(desktopRpc.game, roomId, localRoomModuleLoader);
  const resources = useSyncExternalStore(
    connection.subscribe,
    () => connection.getSnapshot().resources,
  )?.maps;
  const slice = useRoomReplicaSelector(
    roomId,
    (replica) =>
      replica
        ? {
            section: replica.sections.map,
            viewerId: replica.sections.viewerId,
            entities: replica.entities,
          }
        : undefined,
    (a, b) =>
      a === b ||
      (a !== undefined &&
        b !== undefined &&
        a.section === b.section &&
        a.viewerId === b.viewerId &&
        a.entities === b.entities),
  );
  const section = slice?.section;
  const viewerId = slice?.viewerId;
  const entities = slice?.entities;
  const documents = entities ? roomEntitiesDocuments(entities) : undefined;
  return (() => {
    const maps: RoomMap[] = [];
    for (const view of section?.maps ?? []) {
      const resource = resources?.find((item) => item.id === view.id);
      if (resource) maps.push({ resource, view });
    }
    const names = new Map(
      (documents ?? []).map((document) => [documentIdentity(document.path), document.title]),
    );
    const portraits = new Map(
      Object.values(entities ?? {}).map((entity) => [
        documentIdentity(entity.document.path),
        {
          path: entity.document.path,
          avatar: entity.document.avatar,
          image: entity.document.image,
        },
      ]),
    );
    const own = maps.flatMap(({ resource, view }) =>
      view.tokens
        .filter((token) => token.party && token.playerId === viewerId)
        .map((token) => ({ map: resource.id, token })),
    )[0];
    return {
      maps,
      intents: section?.intents ?? {},
      viewerId,
      own,
      tokenName: (token: MapTokenView): string =>
        token.label ??
        (token.document
          ? (names.get(token.document) ?? token.document.split("/").at(-1) ?? token.document)
          : token.id),
      tokenPortrait: (token: MapTokenView) =>
        token.document ? portraits.get(token.document) : undefined,
    };
  })();
}

const resourceWallSegmentsCache = new WeakMap<MapResource, Segment[]>();
const viewKnownWallsCache = new WeakMap<MapView, { resource: MapResource; segments: Segment[] }>();
const viewExplorationCache = new WeakMap<
  MapView,
  {
    resource: MapResource;
    grid: ReturnType<typeof explorationGrid>;
    bits: Uint8Array;
  }
>();

function cachedResourceWalls(resource: MapResource): Segment[] {
  let cached = resourceWallSegmentsCache.get(resource);
  if (!cached) {
    cached = resource.walls.flatMap((points) => polylineSegments(points));
    resourceWallSegmentsCache.set(resource, cached);
  }
  return cached;
}

/** 玩家可知的阻挡：配置的墙与尚未揭示的秘门。 */
export function knownWalls(resource: MapResource, view: MapView): Segment[] {
  const cached = viewKnownWallsCache.get(view);
  if (cached && cached.resource === resource) return cached.segments;
  const base = cachedResourceWalls(resource);
  const segments = view.barriers.length
    ? [...base, ...view.barriers.map(([a, b]) => ({ a, b }))]
    : base;
  viewKnownWallsCache.set(view, { resource, segments });
  return segments;
}

function cachedExploration(resource: MapResource, view: MapView) {
  const cached = viewExplorationCache.get(view);
  if (cached && cached.resource === resource) return cached;
  const grid = explorationGrid(resource);
  const bits = decodeExploration(view.explored, grid);
  const entry = { resource, grid, bits };
  viewExplorationCache.set(view, entry);
  return entry;
}

export function unitLabel(resource: MapResource) {
  return resource.grid.unit;
}

export interface PlanSummary {
  readonly path: MapPoint[];
  readonly length: number | null;
  readonly explore: boolean;
  readonly blocked: boolean;
  readonly location?: MapLocationView;
}

export function summarizePlan(map: RoomMap, plan: MovementPlan): PlanSummary | undefined {
  const token = map.view.tokens.find((item) => item.id === plan.token);
  if (!token) return undefined;
  if ("location" in plan) {
    const location = map.view.locations.find((item) => item.id === plan.location);
    if (!location) return undefined;
    return {
      path: [token.at, location.at],
      length: null,
      explore: false,
      blocked: false,
      location,
    };
  }
  const path: MapPoint[] = [token.at, ...plan.waypoints];
  const { grid, bits } = cachedExploration(map.resource, map.view);
  const explore = !isExplored(bits, grid, path.at(-1)!);
  return {
    path,
    length: explore ? null : round(measurePath(map.resource.grid, path).total),
    explore,
    blocked: Boolean(firstKnownBlocked(path, knownWalls(map.resource, map.view), bits, grid)),
  };
}

export function distanceText(length: number | null, unit: string, explore: boolean) {
  return explore || length === null ? "前往未探索区域" : `约 ${length} ${unit}`;
}
