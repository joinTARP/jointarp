import { documentIdentity } from "@jointarp/module/document-path";
import { locationVisibleField, type MapPoint, type ModuleMap } from "@jointarp/module/map";
import { round } from "@jointarp/module/map-geometry";
import type { ModuleDocument } from "@jointarp/module/module-document";

import type { MapResource, MapSection, MapView } from "../../shared/map";
import { isParty, partyVision, tokensOn, visibleTokens } from "./map-space";
import type { MapState } from "./map-state";

export function mapResources(maps: readonly ModuleMap[]): MapResource[] {
  return maps.map(({ id, path, config }) => ({
    id,
    path,
    name: config.name,
    type: config.type,
    ...(config.description ? { description: config.description } : {}),
    image: config.image,
    width: config.width,
    height: config.height,
    grid: config.grid,
    walls: config.walls.map((wall) => wall.points),
  }));
}

const roundPoint = (point: readonly [number, number]): MapPoint => [
  round(point[0]),
  round(point[1]),
];

/** 按全队视野投影队伍已知的地图；视野外的标记与未揭示的秘门不进入投影。 */
export function projectMapSection(
  maps: readonly ModuleMap[],
  state: MapState,
  party: ReadonlyMap<string, string>,
  relayed: ReadonlySet<string> = new Set(),
  documents: readonly Pick<ModuleDocument, "path" | "values">[] = [],
): MapSection {
  const documentsByIdentity = new Map(
    documents.map((document) => [documentIdentity(document.path), document]),
  );
  const views: MapView[] = [];
  for (const map of maps) {
    const room = state.maps[map.id];
    if (!room?.known) continue;
    const polygons = partyVision(map, room, state, party).map(({ polygon }) =>
      polygon.map(roundPoint),
    );
    const visible = visibleTokens(map, state, party, polygons);
    views.push({
      id: map.id,
      type: map.config.type,
      ...(map.config.parent && state.maps[map.config.parent]?.known
        ? { parent: map.config.parent }
        : {}),
      explored: room.explored,
      visible: polygons,
      doors: map.config.doors
        .filter((door) => room.doors[door.id]?.revealed)
        .map((door) => ({
          id: door.id,
          from: door.from,
          to: door.to,
          open: Boolean(room.doors[door.id]?.open),
        })),
      barriers: map.config.doors
        .filter((door) => !room.doors[door.id]?.revealed)
        .map((door) => [door.from, door.to] as const),
      locations: map.config.locations
        .filter((location) => {
          if (!location.document) return true;
          const document = documentsByIdentity.get(location.document);
          return document?.values?.[locationVisibleField(location)] === true;
        })
        .map((location) => ({
          id: location.id,
          name: location.name,
          at: location.at,
          ...(location.scene ? { scene: location.scene } : {}),
        })),
      tokens: tokensOn(state, map.id)
        .filter(([id]) => visible.has(id))
        .map(([id, token]) => {
          const playerId = token.document ? party.get(token.document) : undefined;
          return {
            id,
            ...(token.document ? { document: token.document } : {}),
            ...(token.label ? { label: token.label } : {}),
            at: token.at,
            size: token.size,
            party: isParty(token, party),
            ...(playerId ? { playerId } : {}),
            ...(playerId && relayed.has(playerId) ? { relay: true } : {}),
          };
        }),
    });
  }
  return {
    maps: views,
    intents: Object.fromEntries(
      Object.entries(state.intents).map(([id, intent]) => [
        id,
        {
          status: intent.status,
          progress: intent.progress,
          ...(intent.reason !== undefined ? { reason: intent.reason } : {}),
        },
      ]),
    ),
  };
}
