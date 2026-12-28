import {
  mapConnectionSchema,
  mapGridSchema,
  mapLocationSchema,
  mapPointSchema,
  mapRegionSchema,
  mapStartSchema,
  type MapConfig,
  type MapPoint,
} from "@jointarp/module/map";
import { z } from "zod";

export const vertexEditSchema = z.strictObject({
  layer: z.enum(["walls", "doors", "regions", "locations", "starts"]),
  index: z.number().int().nonnegative(),
  vertex: z.number().int().nonnegative(),
  at: mapPointSchema,
});
export type VertexEdit = z.infer<typeof vertexEditSchema>;

export function editPoint(map: MapConfig, edit: VertexEdit) {
  const point =
    edit.layer === "walls"
      ? map.walls[edit.index]?.points[edit.vertex]
      : edit.layer === "regions"
        ? map.regions[edit.index]?.points[edit.vertex]
        : edit.layer === "locations"
          ? edit.vertex === 0
            ? map.locations[edit.index]?.at
            : undefined
          : edit.layer === "starts"
            ? edit.vertex === 0
              ? map.starts[edit.index]?.at
              : undefined
            : edit.vertex === 0
              ? map.doors[edit.index]?.from
              : edit.vertex === 1
                ? map.doors[edit.index]?.to
                : undefined;
  if (!point) throw new Error("找不到所选顶点");
  return point;
}

export function polygonCentroid(points: readonly MapPoint[]): MapPoint {
  if (points.length === 0) return [0, 0];
  let area = 0;
  let cx = 0;
  let cy = 0;
  for (let i = 0; i < points.length; i++) {
    const [x1, y1] = points[i];
    const [x2, y2] = points[(i + 1) % points.length];
    const cross = x1 * y2 - x2 * y1;
    area += cross;
    cx += (x1 + x2) * cross;
    cy += (y1 + y2) * cross;
  }
  if (Math.abs(area) < 1e-6) {
    const sum = points.reduce<MapPoint>((acc, p) => [acc[0] + p[0], acc[1] + p[1]], [0, 0]);
    return [sum[0] / points.length, sum[1] / points.length];
  }
  return [cx / (3 * area), cy / (3 * area)];
}

export function nextMapObjectId(map: MapConfig, prefix: string): string {
  const ids = new Set(
    [...map.doors, ...map.regions, ...map.tokens, ...map.starts, ...map.locations].map((o) => o.id),
  );
  let n = 1;
  while (ids.has(`${prefix}-${n}`)) n++;
  return `${prefix}-${n}`;
}

export const mapEditSchema = z.union([
  vertexEditSchema,
  z.strictObject({ kind: z.literal("start"), start: mapStartSchema }),
  z.strictObject({
    kind: z.literal("updateStart"),
    index: z.number().int().nonnegative(),
    start: mapStartSchema,
  }),
  z.strictObject({ kind: z.literal("connect"), link: mapConnectionSchema }),
  z.strictObject({ kind: z.literal("disconnect"), index: z.number().int().nonnegative() }),
  z.strictObject({ kind: z.literal("parent"), parent: z.string().min(1).nullable() }),
  z.strictObject({ kind: z.literal("wall"), points: z.array(mapPointSchema).min(2) }),
  z.strictObject({ kind: z.literal("region"), region: mapRegionSchema }),
  z.strictObject({
    kind: z.literal("updateRegion"),
    index: z.number().int().nonnegative(),
    region: mapRegionSchema,
  }),
  z.strictObject({ kind: z.literal("location"), location: mapLocationSchema }),
  z.strictObject({
    kind: z.literal("updateLocation"),
    index: z.number().int().nonnegative(),
    location: mapLocationSchema,
  }),
  z.strictObject({
    kind: z.literal("meta"),
    name: z.string().trim().min(1).max(80),
    description: z.string().trim().min(1).max(1000).nullable(),
    grid: mapGridSchema,
  }),
  z.strictObject({
    kind: z.literal("delete"),
    layer: z.enum(["walls", "doors", "regions", "locations"]),
    index: z.number().int().nonnegative(),
  }),
  z.strictObject({
    kind: z.literal("door"),
    wall: z.number().int().nonnegative(),
    segment: z.number().int().nonnegative(),
    start: z.number().min(0).max(1),
    end: z.number().min(0).max(1),
  }),
]);
export type MapEdit = z.infer<typeof mapEditSchema>;

function assertUniqueId(
  map: MapConfig,
  id: string,
  ignore?: { layer: "doors" | "regions" | "starts" | "locations" | "tokens"; index: number },
) {
  const layers = [
    ["doors", map.doors],
    ["regions", map.regions],
    ["starts", map.starts],
    ["locations", map.locations],
    ["tokens", map.tokens],
  ] as const;
  for (const [layer, items] of layers) {
    for (let i = 0; i < items.length; i++) {
      if (ignore?.layer === layer && ignore.index === i) continue;
      if (items[i].id === id) throw new Error(`标识重复：${id}`);
    }
  }
}

export function applyMapEdit(map: MapConfig, edit: MapEdit): MapConfig {
  if ("kind" in edit && edit.kind === "parent") {
    const next = { ...map };
    if (edit.parent === null) delete next.parent;
    else next.parent = edit.parent;
    return next;
  }
  if ("kind" in edit && edit.kind === "meta") {
    const next = { ...map, name: edit.name, grid: edit.grid };
    if (edit.description === null) delete next.description;
    else next.description = edit.description;
    return next;
  }
  if ("kind" in edit) {
    if (edit.kind === "start") {
      assertUniqueId(map, edit.start.id);
      const starts = edit.start.default
        ? map.starts.map((item) => {
            const copy = { ...item };
            delete copy.default;
            return copy;
          })
        : [...map.starts];
      return { ...map, starts: [...starts, edit.start] };
    }
    if (edit.kind === "updateStart") {
      const current = map.starts[edit.index];
      if (!current) throw new Error("找不到要修改的起点");
      assertUniqueId(map, edit.start.id, { layer: "starts", index: edit.index });
      const starts = map.starts.map((item, i) => {
        if (i === edit.index) return edit.start;
        if (edit.start.default && item.default) {
          const copy = { ...item };
          delete copy.default;
          return copy;
        }
        return item;
      });
      const connections =
        current.id !== edit.start.id
          ? map.connections.map((link) =>
              link.from === current.id ? { ...link, from: edit.start.id } : link,
            )
          : map.connections;
      return { ...map, starts, connections };
    }
    if (edit.kind === "connect") return { ...map, connections: [...map.connections, edit.link] };
    if (edit.kind === "disconnect")
      return { ...map, connections: map.connections.filter((_, i) => i !== edit.index) };
    if (edit.kind === "region") {
      assertUniqueId(map, edit.region.id);
      return { ...map, regions: [...map.regions, edit.region] };
    }
    if (edit.kind === "updateRegion") {
      if (!map.regions[edit.index]) throw new Error("找不到要修改的区域");
      assertUniqueId(map, edit.region.id, { layer: "regions", index: edit.index });
      const regions = [...map.regions];
      regions[edit.index] = edit.region;
      return { ...map, regions };
    }
    if (edit.kind === "location") {
      if (map.type === "scene") throw new Error("场景地图不能配置概览地点 locations");
      assertUniqueId(map, edit.location.id);
      return { ...map, locations: [...map.locations, edit.location] };
    }
    if (edit.kind === "updateLocation") {
      if (!map.locations[edit.index]) throw new Error("找不到要修改的地点");
      if (map.type === "scene") throw new Error("场景地图不能配置概览地点 locations");
      assertUniqueId(map, edit.location.id, { layer: "locations", index: edit.index });
      const locations = [...map.locations];
      locations[edit.index] = edit.location;
      return { ...map, locations };
    }
  }
  const walls = [...map.walls],
    doors = [...map.doors],
    regions = [...map.regions],
    locations = [...map.locations],
    starts = [...map.starts];
  if (!("kind" in edit)) {
    editPoint(map, edit);
    if (edit.layer === "walls") {
      const points = [...walls[edit.index].points];
      points[edit.vertex] = edit.at;
      walls[edit.index] = { points };
    } else if (edit.layer === "regions") {
      const points = [...regions[edit.index].points];
      points[edit.vertex] = edit.at;
      regions[edit.index] = { ...regions[edit.index], points };
    } else if (edit.layer === "locations") {
      locations[edit.index] = { ...locations[edit.index], at: edit.at };
    } else if (edit.layer === "starts") {
      starts[edit.index] = { ...starts[edit.index], at: edit.at };
    } else {
      doors[edit.index] = { ...doors[edit.index], [edit.vertex === 0 ? "from" : "to"]: edit.at };
    }
  } else if (edit.kind === "wall") {
    walls.push({ points: edit.points });
  } else if (edit.kind === "delete") {
    const items =
      edit.layer === "walls"
        ? walls
        : edit.layer === "doors"
          ? doors
          : edit.layer === "regions"
            ? regions
            : locations;
    if (!items[edit.index]) throw Error("找不到要删除的对象");
    items.splice(edit.index, 1);
  } else {
    const points = walls[edit.wall]?.points;
    const a = points?.[edit.segment],
      b = points?.[edit.segment + 1];
    if (!a || !b || edit.end <= edit.start || (a[0] === b[0] && a[1] === b[1]))
      throw Error("门洞需要同一墙段上两个不同的位置");
    const along = (t: number): [number, number] => [
      a[0] + (b[0] - a[0]) * t,
      a[1] + (b[1] - a[1]) * t,
    ];
    const from = along(edit.start),
      to = along(edit.end);
    const before = points.slice(0, edit.segment + 1),
      after = points.slice(edit.segment + 1);
    if (edit.start > 0) before.push(from);
    if (edit.end < 1) after.unshift(to);
    walls.splice(
      edit.wall,
      1,
      ...[before, after].filter((p) => p.length >= 2).map((points) => ({ points })),
    );
    doors.push({ id: nextMapObjectId(map, "门"), from, to, open: false, secret: false });
  }
  return { ...map, walls, doors, regions, locations, starts };
}
