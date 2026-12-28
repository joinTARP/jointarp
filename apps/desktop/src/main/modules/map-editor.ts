import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { basename, dirname, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { writeFileAtomicSync } from "@jointarp/core/node/storage/write-file-atomic";
import {
  mapConfigSchema,
  mapLineage,
  validateMapDestination,
  validateOverviewLocationScene,
  type MapConfig,
} from "@jointarp/module/map";
import { parseConfig, stringifyConfig } from "@jointarp/module/node/config-file";
import { applyEdits, findNodeAtLocation, modify, parseTree } from "jsonc-parser/lib/esm/main.js";
import { parseTOML, type AST } from "toml-eslint-parser";

import { applyMapEdit, editPoint, type MapEdit, type VertexEdit } from "../../shared/map-vertex";

const mapPathPattern = /^maps\/(?:[^/\\]+\/)*[^/\\]+\.(toml|json)$/iu;
const imageExtensionPattern = /\.(avif|gif|jpe?g|png|svg|webp)$/iu;
const structureLayers = [
  "walls",
  "doors",
  "starts",
  "connections",
  "regions",
  "locations",
] as const;
type StructureLayer = (typeof structureLayers)[number];

function mapIdFromPath(path: string) {
  return path.slice(5).replace(/\.(json|toml)$/iu, "");
}

function validateMapPath(path: string) {
  if (!mapPathPattern.test(path) || path.split("/").some((part) => !part || part.startsWith(".")))
    throw new Error("无效地图路径");
}

function isNotFoundError(error: unknown) {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function isInsideRoot(realRoot: string, target: string) {
  return target === realRoot || target.startsWith(realRoot + sep);
}

function mapFile(root: string, path: string) {
  validateMapPath(path);
  const realRoot = realpathSync(root);
  const file = resolve(realRoot, path);
  if (!isInsideRoot(realRoot, file)) throw new Error("无效地图路径");
  let realFile: string;
  let stat: ReturnType<typeof statSync>;
  try {
    realFile = realpathSync(file);
    stat = statSync(file);
  } catch (error) {
    if (isNotFoundError(error)) throw new Error(`地图文件不存在：${path}`);
    throw error;
  }
  if (realFile !== file || !stat.isFile()) throw new Error("地图必须是模组内的普通文件");
  return file;
}

function assertSafeTargetDir(realRoot: string, targetDir: string) {
  if (!isInsideRoot(realRoot, targetDir)) throw new Error("无效地图路径");
  let cursor = targetDir;
  while (cursor !== realRoot && !existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) throw new Error("无效地图路径");
    cursor = parent;
  }
  let realCursor: string;
  try {
    realCursor = realpathSync(cursor);
  } catch (error) {
    if (isNotFoundError(error)) throw new Error("无效地图路径");
    throw error;
  }
  if (realCursor !== cursor || !lstatSync(cursor).isDirectory()) throw new Error("无效地图路径");
}

const revision = (text: string) => createHash("sha256").update(text).digest("hex");

function cleanValue<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item) => cleanValue(item)) as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (entry !== undefined) out[key] = cleanValue(entry);
    }
    return out as T;
  }
  return value;
}

function serializeFullConfig(config: MapConfig, path: string) {
  return stringifyConfig(cleanValue(config) as Record<string, unknown>, path);
}

export function openMapEdit(root: string, path: string) {
  const text = readFileSync(mapFile(root, path), "utf8");
  return { config: mapConfigSchema.parse(parseConfig(text, path)), revision: revision(text) };
}

function tomlNumbers(source: string) {
  const ranges = new Map<string, [number, number]>();
  function visit(
    node: AST.TOMLTable | AST.TOMLKeyValue | AST.TOMLContentNode,
    path: (string | number)[],
  ) {
    if (node.type === "TOMLTable") node.body.forEach((child) => visit(child, node.resolvedKey));
    else if (node.type === "TOMLKeyValue")
      visit(node.value, [
        ...path,
        ...node.key.keys.map((k) => (k.type === "TOMLBare" ? k.name : k.value)),
      ]);
    else if (node.type === "TOMLArray")
      node.elements.forEach((child, i) => visit(child, [...path, i]));
    else if (node.type === "TOMLInlineTable") node.body.forEach((child) => visit(child, path));
    else if (typeof node.value === "number") ranges.set(JSON.stringify(path), node.range);
  }
  parseTOML(source, { tomlVersion: "1.1" }).body[0].body.forEach((node) => visit(node, []));
  return ranges;
}

function vertexPath(edit: VertexEdit): (string | number)[] {
  if (edit.layer === "walls") return ["walls", edit.index, "points", edit.vertex];
  if (edit.layer === "regions") return ["regions", edit.index, "points", edit.vertex];
  if (edit.layer === "locations") return ["locations", edit.index, "at"];
  if (edit.layer === "starts") return ["starts", edit.index, "at"];
  return ["doors", edit.index, edit.vertex === 0 ? "from" : "to"];
}

function patchVertices(source: string, path: string, config: MapConfig, edits: VertexEdit[]) {
  const isToml = /\.toml$/iu.test(path);
  const toml = isToml ? tomlNumbers(source) : undefined;
  const tree = toml ? undefined : parseTree(source);
  const changes = new Map<number, { end: number; value: number }>();
  let fallback = false;
  for (const edit of edits) {
    const point = editPoint(config, edit);
    const key = vertexPath(edit);
    for (const axis of [0, 1] as const) {
      if (point[axis] === edit.at[axis]) continue;
      const loc = [...key, axis];
      const json = tree && findNodeAtLocation(tree, loc);
      const range = json
        ? [json.offset, json.offset + json.length]
        : toml?.get(JSON.stringify(loc));
      if (!range) {
        if (isToml) fallback = true;
        else throw new Error("无法定位坐标在源文件中的位置");
      } else {
        changes.set(range[0], { end: range[1], value: edit.at[axis] });
      }
    }
    // 新切出的门和墙可能共用端点，和预览一样只替换被拖动的顶点。
    config = applyMapEdit(config, edit);
  }
  if (fallback) return { source: serializeFullConfig(config, path), config };
  for (const [start, { end, value }] of [...changes].sort(([a], [b]) => b - a))
    source = source.slice(0, start) + value + source.slice(end);
  return { source, config };
}

function formatTomlInlineObject(obj: Record<string, unknown>): string | undefined {
  const cleaned = cleanValue(obj);
  const parts: string[] = [];
  for (const [key, value] of Object.entries(cleaned)) {
    const serialized = stringifyConfig({ [key]: value }, "inline.toml").trim();
    if (serialized.includes("\n") || serialized.startsWith("[")) return undefined;
    parts.push(serialized);
  }
  return `{ ${parts.join(", ")} }`;
}

function patchStructure(
  source: string,
  path: string,
  previous: MapConfig,
  next: MapConfig,
  layer: StructureLayer,
) {
  const old = previous[layer],
    items = next[layer];
  let start = 0;
  while (start < old.length && isDeepStrictEqual(old[start], items[start])) start++;
  let end = old.length,
    tail = items.length;
  while (end > start && tail > start && isDeepStrictEqual(old[end - 1], items[tail - 1])) {
    end--;
    tail--;
  }
  if (start === end && start === tail) return source;
  const insert = items.slice(start, tail).map((item) => cleanValue(item));
  if (/\.json$/iu.test(path)) {
    const opts = {
      formattingOptions: {
        insertSpaces: true,
        tabSize: 2,
        eol: source.includes("\r\n") ? "\r\n" : "\n",
      },
    };
    if (!findNodeAtLocation(parseTree(source)!, [layer]))
      return applyEdits(source, modify(source, [layer], insert, opts));
    for (let i = end - 1; i >= start; i--)
      source = applyEdits(source, modify(source, [layer, i], undefined, opts));
    insert.forEach((item, i) => {
      source = applyEdits(
        source,
        modify(source, [layer, start + i], item, { ...opts, isArrayInsertion: true }),
      );
    });
    return source;
  }

  let ast: AST.TOMLProgram;
  try {
    ast = parseTOML(source, { tomlVersion: "1.1" });
  } catch {
    return serializeFullConfig(next, path);
  }
  const nodes = ast.body[0].body;
  const hasSubOrNonArrayTable = nodes.some(
    (node) =>
      node.type === "TOMLTable" &&
      node.resolvedKey[0] === layer &&
      (node.resolvedKey.length > 1 || node.kind !== "array"),
  );
  if (hasSubOrNonArrayTable) return serializeFullConfig(next, path);

  const inline = nodes.find(
    (n) =>
      n.type === "TOMLKeyValue" &&
      n.key.keys.length === 1 &&
      (n.key.keys[0].type === "TOMLBare" ? n.key.keys[0].name : n.key.keys[0].value) === layer,
  );
  if (inline) {
    if (inline.type !== "TOMLKeyValue" || inline.value.type !== "TOMLArray")
      return serializeFullConfig(next, path);
    const arr = inline.value;
    if (arr.elements.some((element) => element.type !== "TOMLInlineTable"))
      return serializeFullConfig(next, path);
    const formatted: string[] = [];
    for (const item of insert) {
      const piece = formatTomlInlineObject(item as Record<string, unknown>);
      if (!piece) return serializeFullConfig(next, path);
      formatted.push(piece);
    }
    const text = formatted.join(", ");
    let patched = source;
    if (start === end) {
      const last = arr.elements.at(-1),
        offset = last?.range[1] ?? arr.range[0] + 1;
      patched = source.slice(0, offset) + (last ? ", " : "") + text + source.slice(offset);
    } else {
      const [a] = arr.elements[start].range;
      const [, b] = arr.elements[end - 1].range;
      if (text) {
        patched = source.slice(0, a) + text + source.slice(b);
      } else {
        const commaAfter = ast.tokens.find(
          (t) =>
            t.range[0] >= b &&
            t.range[0] < (arr.elements[end]?.range[0] ?? arr.range[1]) &&
            t.value === ",",
        );
        if (commaAfter) patched = source.slice(0, a) + source.slice(commaAfter.range[1]);
        else {
          const commaBefore =
            start > 0
              ? [...ast.tokens]
                  .reverse()
                  .find(
                    (t) =>
                      t.range[0] >= arr.elements[start - 1].range[1] &&
                      t.range[1] <= a &&
                      t.value === ",",
                  )
              : undefined;
          patched = commaBefore
            ? source.slice(0, commaBefore.range[0]) + source.slice(b)
            : source.slice(0, a) + source.slice(b);
        }
      }
    }
    try {
      const reparsed = mapConfigSchema.parse(parseConfig(patched, path));
      if (isDeepStrictEqual(next, reparsed)) return patched;
    } catch {
      /* 复杂内联结构回退到完整 TOML 序列化 */
    }
    return serializeFullConfig(next, path);
  }

  // 检查 [[layer]] 表是否连续出现，避免交错表结构被错误拼接。
  const tableIndices = nodes.flatMap((node, index) =>
    node.type === "TOMLTable" && node.resolvedKey[0] === layer ? [index] : [],
  );
  const contiguous = tableIndices.every((index, i) => i === 0 || index === tableIndices[i - 1] + 1);
  if (!contiguous) return serializeFullConfig(next, path);

  const tables = tableIndices.map((index) => nodes[index] as AST.TOMLTable);
  const nl = source.includes("\r\n") ? "\r\n" : "\n";
  const text = insert.length
    ? stringifyConfig({ [layer]: insert }, path)
        .replace(/\r?\n/gu, nl)
        .trimEnd()
    : "";
  const offset = tables[start]?.range[0] ?? source.length;
  let patched = source;
  for (let i = end - 1; i >= start; i--) {
    const [a, b] = tables[i].range;
    patched = patched.slice(0, a) + patched.slice(b);
  }
  patched = patched.slice(0, offset) + (text ? nl + text + nl : "") + patched.slice(offset);
  try {
    const reparsed = mapConfigSchema.parse(parseConfig(patched, path));
    if (isDeepStrictEqual(next, reparsed)) return patched;
  } catch {
    /* 复杂 TOML 结构回退到完整安全序列化 */
  }
  return serializeFullConfig(next, path);
}

function patchParent(source: string, path: string, next: MapConfig, parent?: string) {
  if (/\.json$/iu.test(path)) {
    const opts = {
      formattingOptions: {
        insertSpaces: true,
        tabSize: 2,
        eol: source.includes("\r\n") ? "\r\n" : "\n",
      },
    };
    return applyEdits(source, modify(source, ["parent"], parent, opts));
  }
  const entry = parseTOML(source, { tomlVersion: "1.1" }).body[0].body.find(
    (node) =>
      node.type === "TOMLKeyValue" &&
      node.key.keys.length === 1 &&
      (node.key.keys[0].type === "TOMLBare" ? node.key.keys[0].name : node.key.keys[0].value) ===
        "parent",
  );
  if (entry?.type === "TOMLKeyValue") {
    const [start, end] = parent ? entry.value.range : entry.range;
    const patched =
      source.slice(0, start) + (parent ? JSON.stringify(parent) : "") + source.slice(end);
    try {
      if (isDeepStrictEqual(next, mapConfigSchema.parse(parseConfig(patched, path))))
        return patched;
    } catch {
      /* 回退到完整序列化 */
    }
    return serializeFullConfig(next, path);
  }
  return parent
    ? `parent = ${JSON.stringify(parent)}${source.includes("\r\n") ? "\r\n" : "\n"}${source}`
    : source;
}

function patchMeta(source: string, path: string, next: MapConfig) {
  if (/\.json$/iu.test(path)) {
    const opts = {
      formattingOptions: {
        insertSpaces: true,
        tabSize: 2,
        eol: source.includes("\r\n") ? "\r\n" : "\n",
      },
    };
    source = applyEdits(source, modify(source, ["name"], next.name, opts));
    source = applyEdits(source, modify(source, ["description"], next.description, opts));
    source = applyEdits(source, modify(source, ["grid"], cleanValue(next.grid), opts));
    return source;
  }
  return serializeFullConfig(next, path);
}

function referencedMap(root: string, id: string) {
  if (id.split("/").some((part) => !part || part.startsWith(".") || part.includes("\\")))
    throw new Error("引用地图路径无效");
  const realRoot = realpathSync(root);
  const directory = dirname(`maps/${id}`);
  const location = resolve(realRoot, directory);
  if (!isInsideRoot(realRoot, location)) throw new Error("引用地图路径无效");
  let realLocation: string;
  let stat: ReturnType<typeof statSync>;
  try {
    realLocation = realpathSync(location);
    stat = statSync(location);
  } catch (error) {
    if (isNotFoundError(error)) throw new Error(`引用地图不存在：${id}`);
    throw error;
  }
  if (realLocation !== location || !stat.isDirectory()) throw new Error("引用地图路径无效");
  const files = readdirSync(location)
    .filter(
      (name) =>
        /\.(json|toml)$/iu.test(name) && name.replace(/\.(json|toml)$/iu, "") === basename(id),
    )
    .map((name) => `${directory}/${name}`);
  if (files.length === 0) throw new Error(`引用地图不存在：${id}`);
  if (files.length > 1) throw new Error(`引用地图重名：${id}`);
  return openMapEdit(root, files[0]).config;
}

function findOtherDefaultStart(root: string, currentId: string): string | undefined {
  const realRoot = realpathSync(root);
  const mapsRoot = resolve(realRoot, "maps");
  if (!existsSync(mapsRoot)) return undefined;
  const walk = (directory: string): string | undefined => {
    for (const entry of readdirSync(resolve(realRoot, directory), { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const rel = `${directory}/${entry.name}`;
      if (entry.isDirectory()) {
        const hit = walk(rel);
        if (hit) return hit;
      } else if (entry.isFile() && /\.(json|toml)$/iu.test(entry.name)) {
        const id = mapIdFromPath(rel);
        if (id === currentId) continue;
        try {
          const config = openMapEdit(root, rel).config;
          const def = config.starts.find((start) => start.default);
          if (def) return `${id}/${def.id}`;
        } catch {
          /* 其他地图的语法错误交由列表诊断处理，不阻塞当前地图。 */
        }
      }
    }
    return undefined;
  };
  return walk("maps");
}

function validateDefaultStartUnique(root: string, currentId: string, config: MapConfig) {
  if (!config.starts.some((start) => start.default)) return;
  const other = findOtherDefaultStart(root, currentId);
  if (other)
    throw new Error(`全模组只能有一个默认开局起点 default: true（已在「${other}」中设置）`);
}

export function createMap(root: string, path: string, rawConfig: unknown) {
  validateMapPath(path);
  const realRoot = realpathSync(root);
  const file = resolve(realRoot, path);
  assertSafeTargetDir(realRoot, dirname(file));
  const stem = path.replace(/\.(toml|json)$/iu, "");
  for (const ext of ["toml", "json"] as const) {
    const candidate = resolve(realRoot, `${stem}.${ext}`);
    if (existsSync(candidate))
      throw new Error(
        candidate === file ? `地图文件已存在：${path}` : `已存在同名地图文件：${stem}.${ext}`,
      );
  }
  const config = mapConfigSchema.parse(rawConfig);
  const image = config.image.replaceAll("\\", "/");
  if (!imageExtensionPattern.test(image))
    throw new Error(`底图不是支持的图片格式：${config.image}`);
  if (/^(?:[a-z]+:|\/)/iu.test(image) || image.split("/").includes(".."))
    throw new Error(`底图必须位于模组目录内：${config.image}`);

  const currentId = mapIdFromPath(path);
  if (config.parent) {
    mapLineage(currentId, (id) => {
      if (id === currentId) return config.parent;
      return referencedMap(root, id).parent;
    });
  }
  if (config.type === "overview") {
    for (const location of config.locations)
      if (location.scene)
        validateOverviewLocationScene(
          currentId,
          location,
          location.scene === currentId ? config : referencedMap(root, location.scene),
        );
  }
  validateDefaultStartUnique(root, currentId, config);

  const source = serializeFullConfig(config, path);
  if (!isDeepStrictEqual(config, mapConfigSchema.parse(parseConfig(source, path))))
    throw new Error("地图序列化校验失败");

  mkdirSync(dirname(file), { recursive: true });
  if (existsSync(file)) throw new Error(`地图文件已存在：${path}`);
  writeFileAtomicSync(file, source);
  return { path, id: currentId, config, revision: revision(source) };
}

export function saveMapEdit(root: string, path: string, expected: string, edits: MapEdit[]) {
  const file = mapFile(root, path);
  let source = readFileSync(file, "utf8");
  const conflict = () => {
    throw new Error("地图文件已在外部修改。请保留需要的坐标，退出编辑并重新加载后再修改。");
  };
  if (revision(source) !== expected) conflict();
  let config = mapConfigSchema.parse(parseConfig(source, path));
  for (let i = 0; i < edits.length;) {
    const edit = edits[i++];
    if ("kind" in edit) {
      const next = applyMapEdit(config, edit);
      if (edit.kind === "parent") source = patchParent(source, path, next, next.parent);
      else if (edit.kind === "meta") source = patchMeta(source, path, next);
      else
        for (const layer of structureLayers)
          source = patchStructure(source, path, config, next, layer);
      config = next;
    } else {
      const batch = [edit];
      while (i < edits.length && !("kind" in edits[i])) batch.push(edits[i++] as VertexEdit);
      ({ source, config } = patchVertices(source, path, config, batch));
    }
  }
  const current = mapIdFromPath(path);
  if (edits.some((edit) => "kind" in edit && edit.kind === "parent")) {
    mapLineage(current, (id) => {
      if (id === current) return config.parent;
      return referencedMap(root, id).parent;
    });
  }
  if (edits.some((edit) => "kind" in edit && edit.kind === "connect")) {
    for (const link of config.connections)
      validateMapDestination(current, link, referencedMap(root, link.map));
  }
  if (config.type === "overview" && config.locations.some((item) => item.scene)) {
    for (const location of config.locations)
      if (location.scene)
        validateOverviewLocationScene(
          current,
          location,
          location.scene === current ? config : referencedMap(root, location.scene),
        );
  }
  if (
    edits.some((edit) => "kind" in edit && (edit.kind === "start" || edit.kind === "updateStart"))
  ) {
    validateDefaultStartUnique(root, current, config);
  }
  const validated = mapConfigSchema.parse(parseConfig(source, path));
  if (!isDeepStrictEqual(config, validated)) throw new Error("写入校验失败");
  if (revision(readFileSync(mapFile(root, path), "utf8")) !== expected) conflict();
  writeFileAtomicSync(file, source, { mode: statSync(file).mode });
}
