import { documentIdentity } from "@jointarp/module/document-path";
import type { DocumentType } from "@jointarp/module/document-type";
import {
  mapConfigSchema,
  mapGridSchema,
  mapLocationSchema,
  mapRegionSchema,
  mapStartSchema,
  type MapConfig,
  type MapGrid,
  type MapLocation,
  type MapRegionConfig,
  type MapType,
  type ModuleMap,
} from "@jointarp/module/map";
import type { ModuleDocument } from "@jointarp/module/module-document";
import type { MapEdit } from "@shared/map-vertex";
import { useState } from "react";

import { Button } from "../../components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../../components/ui/dialog";
import { desktopRpc } from "../../desktop-rpc";
import { withCleanup } from "../../with-cleanup";

const inputClass = "bg-background mt-1 block w-full rounded-md border px-2 py-1.5 text-xs";

function documentOptions(
  documents: readonly ModuleDocument[],
): { identity: string; label: string; docType?: string }[] {
  return documents
    .filter((doc) => doc.valid)
    .map((doc) => ({
      identity: documentIdentity(doc.path),
      label: `${doc.title} · ${documentIdentity(doc.path)}`,
      docType: doc.docType,
    }));
}

function booleanFieldsForDocument(
  docValue: string,
  documents: readonly ModuleDocument[],
  documentTypes: readonly DocumentType[],
) {
  const normalized = docValue.trim() ? documentIdentity(docValue.trim()) : "";
  if (!normalized) return [];
  const doc = documents.find((item) => documentIdentity(item.path) === normalized);
  if (!doc?.docType) return [];
  const type = documentTypes.find((item) => item.id === doc.docType);
  return type?.fields.filter((field) => field.type === "boolean") ?? [];
}

export function LocationEditor({
  index,
  location,
  config,
  maps,
  currentMapId,
  documents,
  documentTypes,
  disabled,
  commit,
  onDelete,
}: {
  index: number;
  location: MapLocation;
  config: MapConfig;
  maps: readonly ModuleMap[];
  currentMapId: string;
  documents: readonly ModuleDocument[];
  documentTypes: readonly DocumentType[];
  disabled: boolean;
  commit: (edit: MapEdit) => void;
  onDelete: () => void;
}) {
  const [id, setId] = useState(location.id);
  const [name, setName] = useState(location.name);
  const [x, setX] = useState(String(location.at[0]));
  const [y, setY] = useState(String(location.at[1]));
  const [document, setDocument] = useState(location.document ?? "");
  const [visibleField, setVisibleField] = useState(location.visibleField ?? "");
  const [scene, setScene] = useState(location.scene ?? "");

  const sceneMaps = maps.filter((item) => item.id !== currentMapId && item.config.type === "scene");
  const docs = documentOptions(documents);
  const boolFields = booleanFieldsForDocument(document, documents, documentTypes);
  const hasDoc = document.trim().length > 0;

  const candidate = {
    id: id.trim(),
    name: name.trim(),
    at: [Number(x), Number(y)] as [number, number],
    ...(hasDoc ? { document: document.trim() } : {}),
    ...(hasDoc && visibleField.trim() ? { visibleField: visibleField.trim() } : {}),
    ...(scene.trim() ? { scene: scene.trim() } : {}),
  };
  const parsed = mapLocationSchema.safeParse(candidate);
  const outOfBounds =
    parsed.success &&
    (parsed.data.at[0] < 0 ||
      parsed.data.at[1] < 0 ||
      parsed.data.at[0] > config.width ||
      parsed.data.at[1] > config.height);
  const duplicate =
    parsed.success &&
    [
      ...config.doors.map((item) => item.id),
      ...config.regions.map((item) => item.id),
      ...config.starts.map((item) => item.id),
      ...config.tokens.map((item) => item.id),
      ...config.locations.filter((_, i) => i !== index).map((item) => item.id),
    ].includes(parsed.data.id);

  const errorText = !parsed.success
    ? (parsed.error.issues[0]?.message ?? "地点配置无效")
    : outOfBounds
      ? "坐标超出底图范围"
      : duplicate
        ? `标识重复：${parsed.data.id}`
        : "";

  return (
    <form
      className="space-y-2.5 border-t pt-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (!parsed.success || outOfBounds || duplicate) return;
        commit({ kind: "updateLocation", index, location: parsed.data });
      }}
    >
      <h3 className="font-medium">编辑地点</h3>
      <label className="block text-xs">
        标识（id）
        <input
          className={inputClass}
          value={id}
          disabled={disabled}
          onChange={(e) => setId(e.target.value)}
        />
      </label>
      <label className="block text-xs">
        名称（name）
        <input
          className={inputClass}
          value={name}
          maxLength={80}
          disabled={disabled}
          onChange={(e) => setName(e.target.value)}
        />
      </label>
      <div className="grid grid-cols-2 gap-2">
        <label className="block text-xs">
          X（px）
          <input
            type="number"
            className={inputClass}
            value={x}
            min={0}
            max={config.width}
            disabled={disabled}
            onChange={(e) => setX(e.target.value)}
          />
        </label>
        <label className="block text-xs">
          Y（px）
          <input
            type="number"
            className={inputClass}
            value={y}
            min={0}
            max={config.height}
            disabled={disabled}
            onChange={(e) => setY(e.target.value)}
          />
        </label>
      </div>
      <label className="block text-xs">
        关联文档（document）
        <input
          className={inputClass}
          list={`map-location-docs-${index}`}
          placeholder="可选，如 places/tavern"
          value={document}
          disabled={disabled}
          onChange={(e) => {
            const next = e.target.value;
            setDocument(next);
            if (!next.trim()) setVisibleField("");
          }}
        />
        <datalist id={`map-location-docs-${index}`}>
          {docs.map((item) => (
            <option key={item.identity} value={item.identity}>
              {item.label}
            </option>
          ))}
        </datalist>
      </label>
      <label className="block text-xs">
        可见字段（visibleField）
        <input
          className={inputClass}
          list={`map-location-fields-${index}`}
          placeholder={hasDoc ? "默认 discovered" : "需先关联文档"}
          value={visibleField}
          disabled={disabled || !hasDoc}
          onChange={(e) => setVisibleField(e.target.value)}
        />
        <datalist id={`map-location-fields-${index}`}>
          {boolFields.map((field) => (
            <option key={field.key} value={field.key}>
              {field.label}
            </option>
          ))}
        </datalist>
      </label>
      <label className="block text-xs">
        关联场景（scene）
        <select
          className={inputClass}
          value={scene}
          disabled={disabled}
          onChange={(e) => setScene(e.target.value)}
        >
          <option value="">无关联场景</option>
          {sceneMaps.map((item) => (
            <option key={item.id} value={item.id}>
              {item.config.name} · {item.id}
            </option>
          ))}
          {scene && !sceneMaps.some((item) => item.id === scene) && (
            <option value={scene}>{scene}（当前值）</option>
          )}
        </select>
      </label>
      {errorText && (
        <p role="alert" className="text-destructive text-xs">
          {errorText}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          type="submit"
          size="sm"
          disabled={disabled || !parsed.success || outOfBounds || duplicate}
        >
          应用修改
        </Button>
        <Button
          type="button"
          size="sm"
          variant="destructive"
          disabled={disabled}
          onClick={onDelete}
        >
          删除地点
        </Button>
      </div>
    </form>
  );
}

export function RegionEditor({
  index,
  region,
  config,
  documents,
  disabled,
  commit,
  onDelete,
}: {
  index: number;
  region: MapRegionConfig;
  config: MapConfig;
  documents: readonly ModuleDocument[];
  disabled: boolean;
  commit: (edit: MapEdit) => void;
  onDelete: () => void;
}) {
  const [id, setId] = useState(region.id);
  const [name, setName] = useState(region.name ?? "");
  const [note, setNote] = useState(region.note ?? "");
  const [document, setDocument] = useState(region.document ?? "");
  const [secret, setSecret] = useState(region.secret);

  const docs = documentOptions(documents);
  const candidate = {
    id: id.trim(),
    ...(name.trim() ? { name: name.trim() } : {}),
    points: region.points,
    ...(document.trim() ? { document: document.trim() } : {}),
    secret,
    ...(note.trim() ? { note: note.trim() } : {}),
  };
  const parsed = mapRegionSchema.safeParse(candidate);
  const duplicate =
    parsed.success &&
    [
      ...config.doors.map((item) => item.id),
      ...config.starts.map((item) => item.id),
      ...config.locations.map((item) => item.id),
      ...config.tokens.map((item) => item.id),
      ...config.regions.filter((_, i) => i !== index).map((item) => item.id),
    ].includes(parsed.data.id);

  const errorText = !parsed.success
    ? (parsed.error.issues[0]?.message ?? "区域配置无效")
    : duplicate
      ? `标识重复：${parsed.data.id}`
      : "";

  return (
    <form
      className="space-y-2.5 border-t pt-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (!parsed.success || duplicate) return;
        commit({ kind: "updateRegion", index, region: parsed.data });
      }}
    >
      <h3 className="font-medium">编辑区域</h3>
      <p className="text-muted-foreground text-xs">
        {region.points.length} 个顶点 · 拖动白色顶点可调整形状
      </p>
      <label className="block text-xs">
        标识（id）
        <input
          className={inputClass}
          value={id}
          disabled={disabled}
          onChange={(e) => setId(e.target.value)}
        />
      </label>
      <label className="block text-xs">
        名称（name）
        <input
          className={inputClass}
          value={name}
          maxLength={40}
          placeholder="可选"
          disabled={disabled}
          onChange={(e) => setName(e.target.value)}
        />
      </label>
      <label className="block text-xs">
        说明 / 备注（note）
        <textarea
          className={inputClass}
          rows={3}
          maxLength={500}
          placeholder="可选，供主持参考的空间说明"
          value={note}
          disabled={disabled}
          onChange={(e) => setNote(e.target.value)}
        />
      </label>
      <label className="block text-xs">
        关联文档（document）
        <input
          className={inputClass}
          list={`map-region-docs-${index}`}
          placeholder="可选"
          value={document}
          disabled={disabled}
          onChange={(e) => setDocument(e.target.value)}
        />
        <datalist id={`map-region-docs-${index}`}>
          {docs.map((item) => (
            <option key={item.identity} value={item.identity}>
              {item.label}
            </option>
          ))}
        </datalist>
      </label>
      <label className="flex items-center gap-1.5 text-xs">
        <input
          type="checkbox"
          checked={secret}
          disabled={disabled}
          onChange={(e) => setSecret(e.target.checked)}
        />
        幕后区域（secret，仅向主持描述）
      </label>
      {errorText && (
        <p role="alert" className="text-destructive text-xs">
          {errorText}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" size="sm" disabled={disabled || !parsed.success || duplicate}>
          应用修改
        </Button>
        <Button
          type="button"
          size="sm"
          variant="destructive"
          disabled={disabled}
          onClick={onDelete}
        >
          删除区域
        </Button>
      </div>
    </form>
  );
}

export function StartEditor({
  index,
  start,
  otherDefaultOwner,
  config,
  disabled,
  commit,
}: {
  index: number;
  start: MapConfig["starts"][number];
  otherDefaultOwner?: string;
  config: MapConfig;
  disabled: boolean;
  commit: (edit: MapEdit) => void;
}) {
  const [name, setName] = useState(start.name);
  const [isDefault, setIsDefault] = useState(Boolean(start.default));
  const candidate = {
    id: start.id,
    name: name.trim(),
    at: start.at,
    ...(isDefault ? { default: true } : {}),
  };
  const parsed = mapStartSchema.safeParse(candidate);
  const hasConflict = isDefault && Boolean(otherDefaultOwner);
  return (
    <form
      className="space-y-2 border-t pt-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (!parsed.success || hasConflict) return;
        commit({ kind: "updateStart", index, start: parsed.data });
      }}
    >
      <h3 className="font-medium">编辑起点</h3>
      <p className="text-muted-foreground text-xs">
        标识：{start.id} · 坐标 ({start.at.join(", ")})
      </p>
      <label className="block text-xs">
        名称
        <input
          className={inputClass}
          value={name}
          maxLength={40}
          disabled={disabled}
          onChange={(e) => setName(e.target.value)}
        />
      </label>
      <label className="flex items-center gap-1.5 text-xs">
        <input
          type="checkbox"
          checked={isDefault}
          disabled={disabled || (!isDefault && Boolean(otherDefaultOwner))}
          onChange={(e) => setIsDefault(e.target.checked)}
        />
        设为默认开局起点（default）
      </label>
      {otherDefaultOwner && (
        <p className="text-muted-foreground text-xs">其他地图已设置默认起点：{otherDefaultOwner}</p>
      )}
      {!config.starts.some((item, i) => i !== index && item.default) ? null : isDefault ? (
        <p className="text-muted-foreground text-xs">保存时将取消本图其他起点的默认标记。</p>
      ) : null}
      <Button type="submit" size="sm" disabled={disabled || !parsed.success || hasConflict}>
        应用起点修改
      </Button>
    </form>
  );
}

export function MapMetaEditor({
  config,
  disabled,
  commit,
}: {
  config: MapConfig;
  disabled: boolean;
  commit: (edit: MapEdit) => void;
}) {
  const [name, setName] = useState(config.name);
  const [description, setDescription] = useState(config.description ?? "");
  const [gridType, setGridType] = useState<MapGrid["type"]>(config.grid.type);
  const [unit, setUnit] = useState(config.grid.unit);
  const [size, setSize] = useState(config.grid.type === "square" ? String(config.grid.size) : "50");
  const [distance, setDistance] = useState(
    config.grid.type === "square" ? String(config.grid.distance) : "1",
  );
  const [diagonal, setDiagonal] = useState<"equal" | "alternate" | "euclidean">(
    config.grid.type === "square" ? config.grid.diagonal : "equal",
  );
  const [offsetX, setOffsetX] = useState(
    config.grid.type === "square" ? String(config.grid.offset[0]) : "0",
  );
  const [offsetY, setOffsetY] = useState(
    config.grid.type === "square" ? String(config.grid.offset[1]) : "0",
  );
  const [pixelsPerUnit, setPixelsPerUnit] = useState(
    config.grid.type === "none" ? String(config.grid.pixelsPerUnit) : "50",
  );

  const gridCandidate =
    gridType === "square"
      ? {
          type: "square" as const,
          size: Number(size),
          distance: Number(distance),
          unit: unit.trim(),
          diagonal,
          offset: [Number(offsetX), Number(offsetY)] as [number, number],
        }
      : {
          type: "none" as const,
          pixelsPerUnit: Number(pixelsPerUnit),
          unit: unit.trim(),
        };
  const parsedGrid = mapGridSchema.safeParse(gridCandidate);
  const nameValid = name.trim().length > 0 && name.trim().length <= 80;
  const descValid = description.trim().length <= 1000;
  const valid = nameValid && descValid && parsedGrid.success;

  return (
    <form
      className="space-y-2.5"
      onSubmit={(e) => {
        e.preventDefault();
        if (!valid) return;
        commit({
          kind: "meta",
          name: name.trim(),
          description: description.trim() ? description.trim() : null,
          grid: parsedGrid.data,
        });
      }}
    >
      <h3 className="font-medium">基础元数据</h3>
      <label className="block text-xs">
        地图名称
        <input
          className={inputClass}
          value={name}
          maxLength={80}
          disabled={disabled}
          onChange={(e) => setName(e.target.value)}
        />
      </label>
      <label className="block text-xs">
        地图说明（description）
        <textarea
          className={inputClass}
          rows={3}
          maxLength={1000}
          placeholder="可选"
          value={description}
          disabled={disabled}
          onChange={(e) => setDescription(e.target.value)}
        />
      </label>
      <div className="space-y-2 border-t pt-2.5">
        <h4 className="text-xs font-medium">网格配置（grid）</h4>
        <label className="block text-xs">
          类型
          <select
            className={inputClass}
            value={gridType}
            disabled={disabled}
            onChange={(e) => setGridType(e.target.value as MapGrid["type"])}
          >
            <option value="none">无网格（none）</option>
            <option value="square">方格（square）</option>
          </select>
        </label>
        <label className="block text-xs">
          距离单位
          <input
            className={inputClass}
            value={unit}
            maxLength={16}
            disabled={disabled}
            onChange={(e) => setUnit(e.target.value)}
          />
        </label>
        {gridType === "square" ? (
          <>
            <div className="grid grid-cols-2 gap-2">
              <label className="block text-xs">
                格宽（px）
                <input
                  type="number"
                  step="any"
                  className={inputClass}
                  value={size}
                  disabled={disabled}
                  onChange={(e) => setSize(e.target.value)}
                />
              </label>
              <label className="block text-xs">
                每格距离
                <input
                  type="number"
                  step="any"
                  className={inputClass}
                  value={distance}
                  disabled={disabled}
                  onChange={(e) => setDistance(e.target.value)}
                />
              </label>
            </div>
            <label className="block text-xs">
              斜向计距
              <select
                className={inputClass}
                value={diagonal}
                disabled={disabled}
                onChange={(e) => setDiagonal(e.target.value as "equal" | "alternate" | "euclidean")}
              >
                <option value="equal">等距（equal）</option>
                <option value="alternate">交替（alternate）</option>
                <option value="euclidean">直线（euclidean）</option>
              </select>
            </label>
            <div className="grid grid-cols-2 gap-2">
              <label className="block text-xs">
                偏移 X
                <input
                  type="number"
                  step="any"
                  className={inputClass}
                  value={offsetX}
                  disabled={disabled}
                  onChange={(e) => setOffsetX(e.target.value)}
                />
              </label>
              <label className="block text-xs">
                偏移 Y
                <input
                  type="number"
                  step="any"
                  className={inputClass}
                  value={offsetY}
                  disabled={disabled}
                  onChange={(e) => setOffsetY(e.target.value)}
                />
              </label>
            </div>
          </>
        ) : (
          <label className="block text-xs">
            每单位像素数
            <input
              type="number"
              step="any"
              className={inputClass}
              value={pixelsPerUnit}
              disabled={disabled}
              onChange={(e) => setPixelsPerUnit(e.target.value)}
            />
          </label>
        )}
      </div>
      {!valid && (
        <p role="alert" className="text-destructive text-xs">
          {!nameValid
            ? "请填写地图名称"
            : !descValid
              ? "说明长度不能超过 1000 字符"
              : ((parsedGrid.success ? undefined : parsedGrid.error.issues[0]?.message) ??
                "网格配置无效")}
        </p>
      )}
      <Button type="submit" size="sm" disabled={disabled || !valid}>
        应用元数据
      </Button>
    </form>
  );
}

export function normalizeNewMapPath(raw: string, format: "toml" | "json"): string {
  let value = raw.trim().replaceAll("\\", "/").replace(/^\/+/, "");
  if (!value) return "";
  if (value.startsWith("maps/")) value = value.slice(5);
  value = value.replace(/\.(toml|json)$/iu, "");
  return `maps/${value}.${format}`;
}

export function CreateMapDialog({
  open,
  onOpenChange,
  modulePath,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  modulePath: string;
  onCreated: (id: string) => Promise<void>;
}) {
  const [mapType, setMapType] = useState<MapType>("scene");
  const [format, setFormat] = useState<"toml" | "json">("toml");
  const [filePath, setFilePath] = useState("");
  const [name, setName] = useState("");
  const [image, setImage] = useState("");
  const [width, setWidth] = useState("1024");
  const [height, setHeight] = useState("1024");
  const [gridType, setGridType] = useState<MapGrid["type"]>("none");
  const [unit, setUnit] = useState("米");
  const [pixelsPerUnit, setPixelsPerUnit] = useState("50");
  const [gridSize, setGridSize] = useState("50");
  const [gridDistance, setGridDistance] = useState("1");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const normalizedPath = normalizeNewMapPath(filePath, format);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    if (!normalizedPath) {
      setError("请填写地图文件路径");
      return;
    }
    const grid =
      gridType === "square"
        ? {
            type: "square" as const,
            size: Number(gridSize),
            distance: Number(gridDistance),
            unit: unit.trim(),
            diagonal: "equal" as const,
            offset: [0, 0] as [number, number],
          }
        : {
            type: "none" as const,
            pixelsPerUnit: Number(pixelsPerUnit),
            unit: unit.trim(),
          };
    const parsed = mapConfigSchema.safeParse({
      name: name.trim(),
      type: mapType,
      image: image.trim(),
      width: Number(width),
      height: Number(height),
      grid,
    });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? "地图配置无效");
      return;
    }
    setBusy(true);
    return withCleanup(
      async () => {
        try {
          const created = await desktopRpc.modules.createMap({
            path: modulePath,
            file: normalizedPath,
            config: parsed.data,
          });
          await onCreated(created.id);
          setFilePath("");
          setName("");
          setImage("");
          setError("");
          onOpenChange(false);
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        }
      },
      () => {
        setBusy(false);
      },
    );
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>新建地图</DialogTitle>
          <DialogDescription>在模组 maps/ 目录下创建新的场景或概览地图配置文件。</DialogDescription>
        </DialogHeader>
        <form className="space-y-3" onSubmit={(e) => void submit(e)}>
          <div className="grid grid-cols-2 gap-3">
            <label className="block text-xs">
              地图类型
              <select
                className={inputClass}
                value={mapType}
                disabled={busy}
                onChange={(e) => setMapType(e.target.value as MapType)}
              >
                <option value="scene">场景地图（scene）</option>
                <option value="overview">概览地图（overview）</option>
              </select>
            </label>
            <label className="block text-xs">
              文件格式
              <select
                className={inputClass}
                value={format}
                disabled={busy}
                onChange={(e) => setFormat(e.target.value as "toml" | "json")}
              >
                <option value="toml">TOML</option>
                <option value="json">JSON</option>
              </select>
            </label>
          </div>
          <label className="block text-xs">
            相对路径（保存至 maps/ 下）
            <input
              className={inputClass}
              placeholder="如 tavern 或 scenes/tavern"
              value={filePath}
              disabled={busy}
              onChange={(e) => setFilePath(e.target.value)}
            />
            {normalizedPath && (
              <span className="text-muted-foreground mt-1 block font-mono">
                将写入：{normalizedPath}
              </span>
            )}
          </label>
          <label className="block text-xs">
            地图名称
            <input
              className={inputClass}
              placeholder="如 老橡树酒馆"
              value={name}
              maxLength={80}
              disabled={busy}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <label className="block text-xs">
            底图路径（模组内相对路径）
            <input
              className={inputClass}
              placeholder="如 assets/tavern.png"
              value={image}
              disabled={busy}
              onChange={(e) => setImage(e.target.value)}
            />
          </label>
          <div className="grid grid-cols-2 gap-3">
            <label className="block text-xs">
              宽度（px）
              <input
                type="number"
                min={1}
                max={20000}
                className={inputClass}
                value={width}
                disabled={busy}
                onChange={(e) => setWidth(e.target.value)}
              />
            </label>
            <label className="block text-xs">
              高度（px）
              <input
                type="number"
                min={1}
                max={20000}
                className={inputClass}
                value={height}
                disabled={busy}
                onChange={(e) => setHeight(e.target.value)}
              />
            </label>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <label className="block text-xs">
              网格类型
              <select
                className={inputClass}
                value={gridType}
                disabled={busy}
                onChange={(e) => setGridType(e.target.value as MapGrid["type"])}
              >
                <option value="none">无网格（none）</option>
                <option value="square">方格（square）</option>
              </select>
            </label>
            <label className="block text-xs">
              距离单位
              <input
                className={inputClass}
                value={unit}
                maxLength={16}
                disabled={busy}
                onChange={(e) => setUnit(e.target.value)}
              />
            </label>
          </div>
          {gridType === "square" ? (
            <div className="grid grid-cols-2 gap-3">
              <label className="block text-xs">
                格宽（px）
                <input
                  type="number"
                  step="any"
                  className={inputClass}
                  value={gridSize}
                  disabled={busy}
                  onChange={(e) => setGridSize(e.target.value)}
                />
              </label>
              <label className="block text-xs">
                每格距离
                <input
                  type="number"
                  step="any"
                  className={inputClass}
                  value={gridDistance}
                  disabled={busy}
                  onChange={(e) => setGridDistance(e.target.value)}
                />
              </label>
            </div>
          ) : (
            <label className="block text-xs">
              每单位像素数
              <input
                type="number"
                step="any"
                className={inputClass}
                value={pixelsPerUnit}
                disabled={busy}
                onChange={(e) => setPixelsPerUnit(e.target.value)}
              />
            </label>
          )}
          {error && (
            <p role="alert" className="text-destructive text-xs">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => onOpenChange(false)}
            >
              取消
            </Button>
            <Button type="submit" disabled={busy}>
              {busy ? "创建中…" : "创建地图"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
