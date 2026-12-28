import type { DocumentType } from "@jointarp/module/document-type";
import { mapLineage } from "@jointarp/module/map";
import type { MapConfig, MapPoint, ModuleMap } from "@jointarp/module/map";
import type { ModuleDocument } from "@jointarp/module/module-document";
import {
  applyMapEdit,
  nextMapObjectId,
  polygonCentroid,
  type MapEdit,
  type VertexEdit,
} from "@shared/map-vertex";
import { useQuery } from "@tanstack/react-query";
import { useBlocker } from "@tanstack/react-router";
import {
  Check,
  DoorOpen,
  Layers,
  Link2,
  MapPin,
  MousePointer2,
  Pencil,
  Pentagon,
  Plus,
  Redo2,
  Save,
  Scan,
  SlidersHorizontal,
  Spline,
  Undo2,
  X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { PageToolbarHeader } from "../../components/StickyPageToolbar";
import { Button } from "../../components/ui/button";
import { desktopOrpc, desktopRpc } from "../../desktop-rpc";
import { withCleanup } from "../../with-cleanup";
import { useDocumentImage } from "./document-image";
import { pushMapEdit, redoMapEdit, undoMapEdit, type MapEditHistory } from "./map-editor-history";
import { previewSight } from "./map-inspector-sight";
import { MapConnections } from "./MapConnections";
import {
  CreateMapDialog,
  LocationEditor,
  MapMetaEditor,
  RegionEditor,
  StartEditor,
} from "./MapObjectEditors";

const emptyMaps: readonly ModuleMap[] = [];
const emptyDocuments: readonly ModuleDocument[] = [];
const emptyDocumentTypes: readonly DocumentType[] = [];

export function MapInspector({
  path,
  documents = emptyDocuments,
  documentTypes = emptyDocumentTypes,
}: {
  path: string;
  documents?: readonly ModuleDocument[];
  documentTypes?: readonly DocumentType[];
}) {
  const query = useQuery(desktopOrpc.modules.maps.queryOptions({ input: { path } }));
  const [lastMap, setLastMap] = useState<ModuleMap>();
  const [pendingSelectId, setPendingSelectId] = useState<string>();
  const [createOpen, setCreateOpen] = useState(false);
  const maps = query.data?.maps ?? emptyMaps;
  const hierarchy = (() => {
    const byId = new Map(maps.map((map) => [map.id, map]));
    return maps
      .map((map) => {
        let chain: string[] = [];
        try {
          chain = mapLineage(map.id, (id) => {
            const entry = byId.get(id);
            if (!entry) throw new Error("上级地图缺失");
            return entry.config.parent;
          });
        } catch {
          /* 配置错误由查询结果展示，仍可选中地图修复。 */
        }
        const label = chain.length
          ? chain.map((id) => byId.get(id)!.config.name).join(" › ")
          : map.config.name;
        return { id: map.id, chain, label };
      })
      .sort((a, b) => a.label.localeCompare(b.label, "zh"));
  })();
  const pendingMap = pendingSelectId ? maps.find((map) => map.id === pendingSelectId) : undefined;
  const current = maps.find((map) => map.id === lastMap?.id);
  const stale =
    !!lastMap && !current && !!query.data?.issues.some((issue) => issue.path === lastMap.path);
  const [pinned, setPinned] = useState<ModuleMap>();
  const selected = pinned ?? pendingMap ?? current ?? (stale ? lastMap : maps[0]);
  useEffect(() => {
    if (pendingMap) {
      setLastMap(pendingMap);
      setPendingSelectId(undefined);
    } else if (selected) {
      setLastMap(selected);
    }
  }, [pendingMap, selected]);
  return (
    <>
      <PageToolbarHeader
        title="地图校对"
        description="校对视野、绘制墙门区域、编辑概览地点与连接地图"
        widthClassName="max-w-6xl"
      />
      <section className="mx-auto max-w-6xl space-y-3 px-4 py-4 sm:px-7">
        <div className="bg-background rounded-xl border p-3">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="font-medium">模组地图</h2>
              <p className="text-muted-foreground text-xs">
                {query.isPending ? "正在读取地图…" : `${maps.length} 张地图`}
              </p>
            </div>
            <div className="flex items-center gap-2">
              <Button size="sm" disabled={!!pinned} onClick={() => setCreateOpen(true)}>
                <Plus />
                新建地图
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={query.isFetching || !!pinned}
                onClick={() => void query.refetch()}
              >
                {query.isFetching ? "读取中…" : "重新加载"}
              </Button>
            </div>
          </div>
          {query.isPending && (
            <p className="text-muted-foreground py-6 text-center">正在读取地图列表…</p>
          )}
          {!query.isPending && query.data && maps.length === 0 && (
            <p className="text-muted-foreground py-6 text-center">
              maps 目录中没有可用地图。点击“新建地图”创建，或添加 JSON / TOML 地图后重新加载。
            </p>
          )}
          {maps.length > 0 && (
            <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {hierarchy.map((entry) => {
                const item = maps.find((map) => map.id === entry.id)!;
                const active = selected?.id === item.id;
                return (
                  <div
                    className={`rounded-lg border p-3 ${active ? "border-primary bg-primary/5" : ""}`}
                    key={item.id}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="truncate font-medium">{item.config.name}</p>
                        <p className="text-muted-foreground truncate text-xs">{entry.label}</p>
                      </div>
                      <span className="text-muted-foreground shrink-0 text-xs">
                        {item.config.type === "overview" ? "概览" : "场景"}
                      </span>
                    </div>
                    <p className="text-muted-foreground mt-2 text-xs">
                      {item.config.width} × {item.config.height} px
                      {item.config.type === "overview"
                        ? ` · ${item.config.locations.length} 个地点`
                        : item.config.regions.length > 0
                          ? ` · ${item.config.regions.length} 个区域`
                          : ""}
                    </p>
                    <Button
                      className="mt-3 w-full"
                      size="sm"
                      variant={active ? "secondary" : "outline"}
                      disabled={!!pinned}
                      onClick={() => setLastMap(item)}
                    >
                      {active ? "当前地图" : "查看并编辑"}
                    </Button>
                  </div>
                );
              })}
            </div>
          )}
        </div>
        {query.error && <p role="alert">{query.error.message}</p>}
        {query.data?.issues.map((issue) => (
          <p role="alert" key={issue.path}>
            {issue.path} · {issue.message}
          </p>
        ))}
        {(stale || (query.error && selected)) && (
          <p role="status">
            {selected.config.name}
            （上次有效配置）：读取失败，画布保留上次有效配置。修正文件后可重新加载。
          </p>
        )}
        {query.data && !selected && <p>模组的 maps 目录中没有可预览的地图。</p>}
        {selected && (
          <MapSheet
            key={selected.id}
            maps={maps}
            hierarchy={hierarchy}
            map={selected}
            version={query.dataUpdatedAt}
            root={path}
            documents={documents}
            documentTypes={documentTypes}
            canEdit={!stale && !query.error}
            pin={setPinned}
            reload={() => query.refetch()}
          />
        )}
      </section>
      <CreateMapDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        modulePath={path}
        onCreated={async (id) => {
          setPendingSelectId(id);
          await query.refetch();
        }}
      />
    </>
  );
}

const layers = {
  walls: "墙线",
  doors: "门",
  regions: "区域",
  locations: "地点",
  starts: "起点",
  sight: "视野",
};
type Layer = keyof typeof layers;

function useMapPreview(config: MapConfig) {
  const [session, setSession] = useState<{ config: MapConfig; revision: string }>();
  const [history, setHistory] = useState<MapEditHistory>({ past: [], future: [] });
  const edits = history.past;
  const [moving, setMoving] = useState<VertexEdit>();
  const m = (() => {
    if (!session) return config;
    return (moving ? [...edits, moving] : edits).reduce(applyMapEdit, session.config);
  })();
  const [visible, setVisible] = useState<Record<Layer, boolean>>({
    walls: true,
    doors: true,
    regions: true,
    locations: true,
    starts: true,
    sight: true,
  });
  const [at, setAt] = useState<MapPoint>();
  const objects = [
    ...m.walls.map((w, i) => ({
      key: `walls[${i}]`,
      index: i,
      name: `墙线 ${i + 1}`,
      points: w.points,
      layer: "walls" as const,
    })),
    ...m.doors.map((d, i) => ({
      key: `doors[${i}]`,
      index: i,
      name: d.id,
      points: [d.from, d.to],
      layer: "doors" as const,
    })),
    ...m.starts.map((s, i) => ({
      key: `starts[${i}]`,
      index: i,
      name: s.name,
      points: [s.at],
      layer: "starts" as const,
    })),
    ...m.regions.map((r, i) => ({
      key: `regions[${i}]`,
      index: i,
      name: r.name ?? r.id,
      points: r.points,
      layer: "regions" as const,
    })),
    ...m.locations.map((loc, i) => ({
      key: `locations[${i}]`,
      index: i,
      name: loc.name,
      points: [loc.at],
      layer: "locations" as const,
    })),
  ];
  const point =
    at && at[0] >= 0 && at[1] >= 0 && at[0] <= m.width && at[1] <= m.height ? at : undefined;
  const sight = point && visible.sight && m.type === "scene" ? previewSight(m, point) : [];
  return {
    session,
    setSession,
    edits,
    history,
    setHistory,
    moving,
    setMoving,
    visible,
    setVisible,
    setAt,
    m,
    objects,
    point,
    sight,
  };
}

function MapSheet({
  map,
  hierarchy,
  maps,
  version,
  root,
  documents,
  documentTypes,
  canEdit,
  pin,
  reload,
}: {
  map: ModuleMap;
  maps: readonly ModuleMap[];
  hierarchy: readonly { id: string; chain: string[]; label: string }[];
  version: number;
  root: string;
  documents: readonly ModuleDocument[];
  documentTypes: readonly DocumentType[];
  canEdit: boolean;
  pin: (map: ModuleMap | undefined) => void;
  reload: () => Promise<unknown>;
}) {
  const { path } = map;
  const {
    session,
    setSession,
    edits,
    history,
    setHistory,
    moving,
    setMoving,
    visible,
    setVisible,
    setAt,
    m,
    objects,
    point,
    sight,
  } = useMapPreview(map.config);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [discard, setDiscard] = useState(false);
  const [tool, setTool] = useState<"select" | "wall" | "door" | "region" | "location">("select");
  const [panel, setPanel] = useState<"inspect" | "relationships" | "meta">("inspect");
  const [hover, setHover] = useState<MapPoint>();
  const [line, setLine] = useState<MapPoint[]>([]);
  const [first, setFirst] = useState<{
    wall: number;
    segment: number;
    t: number;
    point: MapPoint;
  }>();
  const isOverview = m.type === "overview";
  const layerKeys: Layer[] = isOverview
    ? ["locations", "starts"]
    : ["walls", "doors", "regions", "starts", "sight"];
  const otherDefaultOwner = maps
    .filter((item) => item.id !== map.id)
    .flatMap((item) =>
      item.config.starts.filter((s) => s.default).map((s) => `${item.id}/${s.id}`),
    )[0];

  useBlocker({
    disabled: !edits.length && !busy && !line.length && !first,
    enableBeforeUnload: true,
    shouldBlockFn: () => {
      setMessage("请先保存或放弃当前编辑。");
      return true;
    },
  });
  function selectTool(value: typeof tool) {
    setTool(value);
    setHover(undefined);
    setLine([]);
    setFirst(undefined);
    setMessage("");
    setDiscard(false);
  }
  function commit(edit: MapEdit, nextKey = "") {
    try {
      applyMapEdit(m, edit);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
      return;
    }
    setHistory((prev) => pushMapEdit(prev, edit));
    setDiscard(false);
    setObjectKey(nextKey);
    selectTool("select");
  }
  const finish = () => {
    setPanel("inspect");
    selectTool("select");
    setSession(undefined);
    setHistory({ past: [], future: [] });
    setMoving(undefined);
    setDiscard(false);
    pin(undefined);
  };
  const file = { path: root, file: path };
  async function begin() {
    setBusy(true);
    pin(map);
    setMessage("");
    return withCleanup(
      async () => {
        try {
          setSession(await desktopRpc.modules.openMapEdit(file));
        } catch (error) {
          setMessage(String(error));
          pin(undefined);
        }
      },
      () => {
        setBusy(false);
      },
    );
  }
  async function save() {
    if (!session) return;
    setBusy(true);
    return withCleanup(
      async () => {
        try {
          await desktopRpc.modules.saveMapEdit({
            ...file,
            revision: session.revision,
            edits: [...edits],
          });
          await reload();
          finish();
          setMessage("地图已保存");
        } catch (error) {
          setMessage(error instanceof Error ? error.message : String(error));
        }
      },
      () => {
        setBusy(false);
      },
    );
  }
  const svgRef = useRef<SVGSVGElement>(null);
  const [camera, setCamera] = useState({ x: 0, y: 0, scale: 1 });
  const drag = useRef<{
    x: number;
    y: number;
    camera: typeof camera;
    moved: boolean;
    id: number;
    handle?: VertexEdit;
  } | null>(null);
  const [objectKey, setObjectKey] = useState("");
  const zoomAt = (scale: number, anchor: MapPoint) =>
    setCamera((prev) => {
      const next = Math.max(1, Math.min(12, scale));
      return {
        scale: next,
        x: anchor[0] - ((anchor[0] - prev.x) * prev.scale) / next,
        y: anchor[1] - ((anchor[1] - prev.y) * prev.scale) / next,
      };
    });
  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const wheel = (e: WheelEvent) => {
      const matrix = svg.getScreenCTM();
      if (!matrix) return;
      e.preventDefault();
      const pt = new DOMPoint(e.clientX, e.clientY).matrixTransform(matrix.inverse());
      zoomAt(camera.scale * (e.deltaY < 0 ? 1.2 : 1 / 1.2), [pt.x, pt.y]);
    };
    svg.addEventListener("wheel", wheel, { passive: false });
    return () => svg.removeEventListener("wheel", wheel);
  }, [camera.scale]);
  const object = objects.find((o) => o.key === objectKey && visible[o.layer]);
  const [copy, setCopy] = useState("");
  const [failed, setFailed] = useState("");
  const localImage = !/^(?:[a-z]+:|[/\\])/i.test(m.image) && !m.image.split(/[/\\]/).includes("..");
  const src = useDocumentImage("", localImage ? m.image : undefined);
  const href = src && src + "&revision=" + version;
  const draft = line.length > 0 || !!first;
  const dirty = edits.length > 0 || draft;
  const canSave = !!session && !!edits.length && !draft && !moving && !busy;
  const labelSize = Math.max(10, Math.min(28, m.width / 70 / Math.sqrt(camera.scale)));
  const locationRadius = Math.max(5, m.width / 120 / Math.sqrt(camera.scale));
  function undo() {
    if (line.length) return setLine(line.slice(0, -1));
    if (first) return setFirst(undefined);
    if (!history.past.length) return;
    selectTool("select");
    setObjectKey("");
    setHistory((prev) => undoMapEdit(prev));
  }
  function redo() {
    if (!history.future.length) return;
    selectTool("select");
    setObjectKey("");
    setHistory((prev) => redoMapEdit(prev));
  }
  function chooseTool(value: typeof tool) {
    setPanel("inspect");
    selectTool(value);
    if (value === "wall") setVisible((v) => ({ ...v, walls: true }));
    if (value === "door") setVisible((v) => ({ ...v, walls: true, doors: true }));
    if (value === "region") setVisible((v) => ({ ...v, regions: true }));
    if (value === "location") setVisible((v) => ({ ...v, locations: true }));
    svgRef.current?.focus({ preventScroll: true });
  }
  function finishRegion() {
    if (line.length < 3) return;
    const id = nextMapObjectId(m, "区域");
    commit(
      {
        kind: "region",
        region: { id, name: id, points: line, secret: false },
      },
      `regions[${m.regions.length}]`,
    );
  }
  function addLocationAt(at: MapPoint) {
    const id = nextMapObjectId(m, "地点");
    commit(
      {
        kind: "location",
        location: { id, name: id, at },
      },
      `locations[${m.locations.length}]`,
    );
  }
  const deletable =
    object &&
    (object.layer === "walls" ||
      object.layer === "doors" ||
      object.layer === "regions" ||
      object.layer === "locations");
  const deleteSelected = () => {
    if (!deletable || !object) return;
    commit({
      kind: "delete",
      layer: object.layer as "walls" | "doors" | "regions" | "locations",
      index: object.index,
    });
  };
  const hint =
    tool === "wall"
      ? line.length
        ? `已标记 ${line.length} 个墙角，再点下一处墙角或完成墙线。`
        : "点击第一个墙角开始绘制。"
      : tool === "region"
        ? line.length >= 3
          ? `已标记 ${line.length} 个顶点，点击“完成区域”或按 Enter 闭合多边形。`
          : `已标记 ${line.length} 个顶点，区域至少需要 3 个顶点。`
        : tool === "location"
          ? "点击底图放置新地点。"
          : tool === "door"
            ? first
              ? "在同一墙段点另一端，确定门洞宽度。"
              : "在已有墙线上点击门洞的第一端。"
            : panel === "relationships"
              ? "点击底图选取起点位置，已有起点可直接配对。"
              : panel === "meta"
                ? "在右侧修改地图名称、说明与网格配置。"
                : session
                  ? isOverview
                    ? "点击地点选中并拖动调整坐标，或使用“加地点”在画布新增。"
                    : "点击墙线、门、区域或起点选中，拖动白色顶点调整形状，按 Delete 删除。"
                  : isOverview
                    ? "点击地点查看配置，拖动画布平移。"
                    : "点击底图查看坐标与视野，拖动画布平移。";
  return (
    <section
      aria-label="地图工作区"
      className="bg-background @container overflow-hidden rounded-xl border text-sm"
      onKeyDown={(e) => {
        if (!session || busy || e.nativeEvent.isComposing) return;
        const target = e.target as HTMLElement;
        if (target.closest("input, select, textarea, [contenteditable=true]")) return;
        const mod = e.ctrlKey || e.metaKey;
        if (mod && !e.shiftKey && e.key.toLowerCase() === "s") {
          e.preventDefault();
          if (canSave) void save();
        } else if (
          (mod && e.shiftKey && e.key.toLowerCase() === "z") ||
          (e.ctrlKey && !e.shiftKey && e.key.toLowerCase() === "y")
        ) {
          e.preventDefault();
          redo();
        } else if (mod && !e.shiftKey && e.key.toLowerCase() === "z") {
          e.preventDefault();
          undo();
        } else if (
          (e.key === "Delete" || e.key === "Backspace") &&
          tool === "select" &&
          deletable
        ) {
          e.preventDefault();
          deleteSelected();
        } else if (e.key === "Escape" && tool !== "select") {
          e.preventDefault();
          chooseTool("select");
        } else if (
          e.key === "Enter" &&
          e.target === svgRef.current &&
          tool === "wall" &&
          line.length >= 2
        ) {
          e.preventDefault();
          commit({ kind: "wall", points: line });
        } else if (
          e.key === "Enter" &&
          e.target === svgRef.current &&
          tool === "region" &&
          line.length >= 3
        ) {
          e.preventDefault();
          finishRegion();
        }
      }}
    >
      <header className="flex flex-wrap items-center gap-2 border-b px-3 py-2">
        <div className="mr-auto min-w-0">
          <strong className="block truncate">{m.name}</strong>
          <span className="text-muted-foreground block truncate text-xs">
            {session ? `编辑中 · ${path}` : path}
          </span>
        </div>
        {session ? (
          <>
            <span role="status" className="text-muted-foreground text-xs">
              {busy ? "正在保存…" : dirty ? "有未保存更改" : "已保存"}
            </span>
            <Button size="sm" variant="ghost" disabled={busy || !dirty} onClick={undo}>
              <Undo2 />
              撤销
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={busy || !history.future.length}
              onClick={redo}
            >
              <Redo2 />
              重做
            </Button>
            <Button size="sm" disabled={!canSave} onClick={() => void save()}>
              <Save />
              保存地图
            </Button>
            <Button
              size="sm"
              variant={discard ? "destructive" : "ghost"}
              disabled={busy}
              onClick={() => {
                if (dirty && !discard) {
                  setDiscard(true);
                  return;
                }
                finish();
                setMessage("");
                void reload();
              }}
            >
              {discard ? "确认放弃更改" : "退出编辑"}
            </Button>
            {discard && (
              <Button size="sm" variant="outline" onClick={() => setDiscard(false)}>
                继续编辑
              </Button>
            )}
          </>
        ) : (
          <Button size="sm" disabled={busy || !canEdit} onClick={() => void begin()}>
            <Pencil />
            编辑地图
          </Button>
        )}
      </header>
      {session && (
        <div
          className="flex flex-wrap items-center gap-1 border-b p-2"
          role="group"
          aria-label="编辑工具"
        >
          <Button
            size="sm"
            variant={panel === "inspect" && tool === "select" ? "secondary" : "ghost"}
            aria-pressed={panel === "inspect" && tool === "select"}
            disabled={busy || draft}
            onClick={() => chooseTool("select")}
          >
            <MousePointer2 />
            选择
          </Button>
          {isOverview ? (
            <Button
              size="sm"
              variant={panel === "inspect" && tool === "location" ? "secondary" : "ghost"}
              aria-pressed={panel === "inspect" && tool === "location"}
              disabled={busy || draft}
              onClick={() => chooseTool("location")}
            >
              <MapPin />
              加地点
            </Button>
          ) : (
            (
              [
                { value: "wall", label: "画墙", Icon: Spline },
                { value: "door", label: "开门洞", Icon: DoorOpen },
                { value: "region", label: "画区域", Icon: Pentagon },
              ] as const
            ).map(({ value, label, Icon }) => (
              <Button
                size="sm"
                key={value}
                variant={panel === "inspect" && tool === value ? "secondary" : "ghost"}
                aria-pressed={panel === "inspect" && tool === value}
                disabled={busy || draft || (value === "door" && !m.walls.length)}
                onClick={() => chooseTool(value)}
              >
                <Icon />
                {label}
              </Button>
            ))
          )}
          <Button
            size="sm"
            variant={panel === "relationships" ? "secondary" : "ghost"}
            aria-pressed={panel === "relationships"}
            disabled={busy || draft}
            onClick={() => {
              selectTool("select");
              setPanel("relationships");
            }}
          >
            <Link2 />
            地图关系
          </Button>
          <Button
            size="sm"
            variant={panel === "meta" ? "secondary" : "ghost"}
            aria-pressed={panel === "meta"}
            disabled={busy || draft}
            onClick={() => {
              selectTool("select");
              setPanel("meta");
            }}
          >
            <SlidersHorizontal />
            地图设置
          </Button>
          {tool === "wall" && (
            <Button
              size="sm"
              disabled={busy || line.length < 2}
              onClick={() => commit({ kind: "wall", points: line })}
            >
              <Check />
              完成墙线
            </Button>
          )}
          {tool === "region" && (
            <Button size="sm" disabled={busy || line.length < 3} onClick={finishRegion}>
              <Check />
              完成区域
            </Button>
          )}
          {tool !== "select" && (
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => chooseTool("select")}>
              <X />
              取消绘制
            </Button>
          )}
        </div>
      )}
      <div className="bg-muted/30 flex flex-wrap items-center justify-between gap-2 px-3 py-1.5">
        <p aria-live="polite" className="text-xs">
          {message || hint}
        </p>
        <div className="flex items-center gap-1">
          <Button
            variant="outline"
            size="sm"
            onClick={() =>
              zoomAt(camera.scale / 1.5, [
                camera.x + m.width / 2 / camera.scale,
                camera.y + m.height / 2 / camera.scale,
              ])
            }
            disabled={camera.scale <= 1}
            aria-label="缩小"
          >
            −
          </Button>
          <span className="min-w-10 text-center font-mono text-xs tabular-nums">
            {Math.round(camera.scale * 100)}%
          </span>
          <Button
            variant="outline"
            size="sm"
            onClick={() =>
              zoomAt(camera.scale * 1.5, [
                camera.x + m.width / 2 / camera.scale,
                camera.y + m.height / 2 / camera.scale,
              ])
            }
            disabled={camera.scale >= 12}
            aria-label="放大"
          >
            ＋
          </Button>
          <Button variant="outline" size="sm" onClick={() => setCamera({ x: 0, y: 0, scale: 1 })}>
            <Scan />
            适应全图
          </Button>
        </div>
      </div>
      <div className="grid items-start @min-[48rem]:grid-cols-[minmax(0,1fr)_18rem]">
        <div className="min-w-0">
          {(!href || failed === href) && <p role="alert">无法载入底图 · {m.image}</p>}
          <div className="overflow-hidden bg-neutral-900">
            <svg
              ref={svgRef}
              tabIndex={0}
              onPointerLeave={() => setHover(undefined)}
              viewBox={`${camera.x} ${camera.y} ${m.width / camera.scale} ${m.height / camera.scale}`}
              aria-label="地图校对画布"
              className="block h-[55vh] w-full cursor-crosshair touch-none"
              onPointerDown={(e) => {
                if (e.button !== 0 || !e.isPrimary) return;
                e.currentTarget.focus({ preventScroll: true });
                const target = e.target as Element;
                const vertex = target.getAttribute("data-vertex");
                const dragNode = target.closest("[data-drag-layer]");
                let handle: VertexEdit | undefined;
                if (session && !busy && tool === "select") {
                  if (
                    vertex !== null &&
                    object &&
                    (object.layer === "walls" ||
                      object.layer === "doors" ||
                      object.layer === "regions" ||
                      object.layer === "locations" ||
                      object.layer === "starts")
                  ) {
                    const idx = Number(vertex);
                    handle = {
                      layer: object.layer,
                      index: object.index,
                      vertex: idx,
                      at: object.points[idx],
                    };
                  } else if (dragNode) {
                    const dragLayer = dragNode.getAttribute("data-drag-layer") as
                      | "locations"
                      | "starts";
                    const dragIndex = Number(dragNode.getAttribute("data-drag-index"));
                    const item =
                      dragLayer === "locations" ? m.locations[dragIndex] : m.starts[dragIndex];
                    if (item) {
                      setObjectKey(`${dragLayer}[${dragIndex}]`);
                      handle = {
                        layer: dragLayer,
                        index: dragIndex,
                        vertex: 0,
                        at: item.at,
                      };
                    }
                  }
                }
                drag.current = {
                  handle,
                  x: e.clientX,
                  y: e.clientY,
                  camera,
                  moved: false,
                  id: e.pointerId,
                };
                e.currentTarget.setPointerCapture(e.pointerId);
              }}
              onPointerMove={(e) => {
                const start = drag.current,
                  matrix = e.currentTarget.getScreenCTM();
                if (!start && (tool === "wall" || tool === "region") && line.length && matrix) {
                  const p = new DOMPoint(e.clientX, e.clientY).matrixTransform(matrix.inverse());
                  setHover(
                    p.x >= 0 && p.y >= 0 && p.x <= m.width && p.y <= m.height
                      ? [p.x, p.y]
                      : undefined,
                  );
                }
                if (!start || start.id !== e.pointerId || !matrix) return;
                const dx = e.clientX - start.x,
                  dy = e.clientY - start.y;
                if (!start.moved && Math.hypot(dx, dy) < 4) return;
                start.moved = true;
                if (start.handle) {
                  const pt = new DOMPoint(e.clientX, e.clientY).matrixTransform(matrix.inverse());
                  setMoving({
                    ...start.handle,
                    at: [
                      Math.max(0, Math.min(m.width, Math.round(pt.x))),
                      Math.max(0, Math.min(m.height, Math.round(pt.y))),
                    ],
                  });
                  return;
                }
                setCamera({
                  ...start.camera,
                  x: start.camera.x - dx / matrix.a,
                  y: start.camera.y - dy / matrix.d,
                });
              }}
              onLostPointerCapture={() => {
                drag.current = null;
                setMoving(undefined);
              }}
              onPointerUp={(e) => {
                const start = drag.current,
                  matrix = e.currentTarget.getScreenCTM();
                if (!start || start.id !== e.pointerId || !matrix) return;
                if (start.handle) {
                  if (start.moved) {
                    const pt = new DOMPoint(e.clientX, e.clientY).matrixTransform(matrix.inverse());
                    const at: MapPoint = [
                      Math.max(0, Math.min(m.width, Math.round(pt.x))),
                      Math.max(0, Math.min(m.height, Math.round(pt.y))),
                    ];
                    if (at.some((v, i) => v !== start.handle!.at[i]))
                      setHistory((prev) => pushMapEdit(prev, { ...start.handle!, at }));
                    setDiscard(false);
                  } else {
                    setObjectKey(`${start.handle.layer}[${start.handle.index}]`);
                    setAt(start.handle.at);
                  }
                  setMoving(undefined);
                  return;
                }
                if (start.moved) return;
                const pos = new DOMPoint(e.clientX, e.clientY).matrixTransform(matrix.inverse());
                if (pos.x < 0 || pos.y < 0 || pos.x > m.width || pos.y > m.height) return;
                if (busy) return;
                const rounded: MapPoint = [Math.round(pos.x), Math.round(pos.y)];
                if (tool === "wall" || tool === "region") {
                  if (!line.length || line.at(-1)!.some((v, i) => v !== rounded[i]))
                    setLine([...line, rounded]);
                  return;
                }
                if (tool === "location") {
                  addLocationAt(rounded);
                  return;
                }
                if (tool === "door") {
                  let best: typeof first,
                    nearest = 12 / matrix.a;
                  for (const [wall, w] of m.walls.entries())
                    for (let segment = 0; segment < w.points.length - 1; segment++) {
                      if (first && (wall !== first.wall || segment !== first.segment)) continue;
                      const [a, b] = w.points.slice(segment, segment + 2),
                        dx = b[0] - a[0],
                        dy = b[1] - a[1];
                      if (!dx && !dy) continue;
                      const t = Math.min(
                        1,
                        Math.max(
                          0,
                          ((pos.x - a[0]) * dx + (pos.y - a[1]) * dy) / (dx * dx + dy * dy),
                        ),
                      );
                      const point: MapPoint = [a[0] + t * dx, a[1] + t * dy],
                        d = Math.hypot(pos.x - point[0], pos.y - point[1]);
                      if (d <= nearest) {
                        nearest = d;
                        best = { wall, segment, t, point };
                      }
                    }
                  if (!best) {
                    setMessage("请点击同一墙段上的位置");
                    return;
                  }
                  if (!first) {
                    setFirst(best);
                    setMessage("");
                    return;
                  }
                  if (
                    Math.hypot(best.point[0] - first.point[0], best.point[1] - first.point[1]) < 1
                  ) {
                    setMessage("门洞两端至少相距一个像素");
                    return;
                  }
                  commit({
                    kind: "door",
                    wall: first.wall,
                    segment: first.segment,
                    start: Math.min(first.t, best.t),
                    end: Math.max(first.t, best.t),
                  });
                  return;
                }
                setObjectKey(
                  document
                    .elementFromPoint(e.clientX, e.clientY)
                    ?.closest("[data-object]")
                    ?.getAttribute("data-object") ?? "",
                );
                setAt(rounded);
                setCopy("");
              }}
            >
              {href && (
                <image
                  href={href}
                  width={m.width}
                  height={m.height}
                  preserveAspectRatio="none"
                  onError={() => setFailed(href)}
                />
              )}
              {sight.length > 0 && (
                <polygon points={sight.join(" ")} fill="#a3e635" fillOpacity=".32" />
              )}
              {visible.regions &&
                m.regions.map((r, i) => {
                  const selectedRegion = objectKey === `regions[${i}]`;
                  const center = polygonCentroid(r.points);
                  return (
                    <g
                      key={r.id}
                      data-object={`regions[${i}]`}
                      data-selected={selectedRegion ? "true" : undefined}
                    >
                      <polygon
                        points={r.points.join(" ")}
                        fill={selectedRegion ? "#22d3ee55" : r.secret ? "#a855f733" : "#38bdf833"}
                        stroke={selectedRegion ? "#67e8f9" : r.secret ? "#c084fc" : "#38bdf8"}
                        strokeWidth={selectedRegion ? 2.5 : 1.5}
                        strokeDasharray={r.secret ? "6 4" : undefined}
                        vectorEffect="non-scaling-stroke"
                      >
                        <title>
                          {r.name ?? r.id}
                          {r.secret ? "（幕后区域）" : ""}
                        </title>
                      </polygon>
                      <text
                        x={center[0]}
                        y={center[1]}
                        textAnchor="middle"
                        dominantBaseline="middle"
                        fontSize={labelSize}
                        fontWeight={selectedRegion ? 700 : 600}
                        fill={selectedRegion ? "#ecfeff" : "#e0f2fe"}
                        stroke="#0f172a"
                        strokeWidth={Math.max(2, labelSize / 4)}
                        paintOrder="stroke"
                        pointerEvents="none"
                      >
                        {r.name ?? r.id}
                      </text>
                    </g>
                  );
                })}
              {visible.walls &&
                m.walls.map((w, i) => (
                  <g
                    key={i}
                    data-object={`walls[${i}]`}
                    data-selected={objectKey === `walls[${i}]` ? "true" : undefined}
                  >
                    <polyline
                      points={w.points.join(" ")}
                      fill="none"
                      stroke="transparent"
                      strokeWidth="12"
                      vectorEffect="non-scaling-stroke"
                    />
                    <polyline
                      points={w.points.join(" ")}
                      fill="none"
                      stroke={objectKey === `walls[${i}]` ? "#22d3ee" : "#f8fafc"}
                      strokeWidth={objectKey === `walls[${i}]` ? 4 : 2}
                      vectorEffect="non-scaling-stroke"
                    />
                  </g>
                ))}
              {visible.doors &&
                m.doors.map((d, i) => (
                  <line
                    data-object={`doors[${i}]`}
                    data-selected={objectKey === `doors[${i}]` ? "true" : undefined}
                    key={d.id}
                    x1={d.from[0]}
                    y1={d.from[1]}
                    x2={d.to[0]}
                    y2={d.to[1]}
                    stroke={objectKey === `doors[${i}]` ? "#fde047" : "#f59e0b"}
                    strokeWidth={objectKey === `doors[${i}]` ? 8 : 5}
                    strokeDasharray={d.open ? "6 4" : undefined}
                    vectorEffect="non-scaling-stroke"
                  >
                    <title>
                      {d.id} · {d.open ? "开启" : "关闭"}
                      {d.secret ? " · 秘门" : ""}
                    </title>
                  </line>
                ))}
              {visible.locations &&
                m.locations.map((loc, i) => {
                  const selectedLoc = objectKey === `locations[${i}]`;
                  return (
                    <g
                      key={loc.id}
                      data-object={`locations[${i}]`}
                      data-drag-layer={
                        session && !busy && tool === "select" ? "locations" : undefined
                      }
                      data-drag-index={session && !busy && tool === "select" ? i : undefined}
                      data-selected={selectedLoc ? "true" : undefined}
                      className={session && tool === "select" ? "cursor-move" : "cursor-pointer"}
                    >
                      <circle
                        cx={loc.at[0]}
                        cy={loc.at[1]}
                        r={selectedLoc ? locationRadius * 1.35 : locationRadius}
                        fill={selectedLoc ? "#fbbf24" : "#f97316"}
                        stroke={selectedLoc ? "#fffbeb" : "#111827"}
                        strokeWidth={selectedLoc ? 2.5 : 1.5}
                        vectorEffect="non-scaling-stroke"
                      >
                        <title>
                          {loc.name}（{loc.id}）{loc.scene ? ` → ${loc.scene}` : ""}
                        </title>
                      </circle>
                      <text
                        x={loc.at[0]}
                        y={loc.at[1] - locationRadius * 1.6}
                        textAnchor="middle"
                        fontSize={labelSize}
                        fontWeight={selectedLoc ? 700 : 600}
                        fill={selectedLoc ? "#fef08a" : "#fff7ed"}
                        stroke="#0f172a"
                        strokeWidth={Math.max(2, labelSize / 4)}
                        paintOrder="stroke"
                        pointerEvents="none"
                      >
                        {loc.name}
                      </text>
                    </g>
                  );
                })}
              {visible.starts &&
                m.starts.map((s, i) => {
                  const selectedStart = objectKey === `starts[${i}]`;
                  const r = selectedStart ? m.width / 140 : m.width / 180;
                  return (
                    <g
                      key={s.id}
                      data-object={`starts[${i}]`}
                      data-drag-layer={session && !busy && tool === "select" ? "starts" : undefined}
                      data-drag-index={session && !busy && tool === "select" ? i : undefined}
                      data-selected={selectedStart ? "true" : undefined}
                      className={session && tool === "select" ? "cursor-move" : "cursor-pointer"}
                    >
                      {s.default && (
                        <circle
                          cx={s.at[0]}
                          cy={s.at[1]}
                          r={r * 1.6}
                          fill="none"
                          stroke="#facc15"
                          strokeWidth={2}
                          vectorEffect="non-scaling-stroke"
                        />
                      )}
                      <circle
                        cx={s.at[0]}
                        cy={s.at[1]}
                        r={r}
                        fill={selectedStart ? "#5eead4" : "#2dd4bf"}
                        stroke={selectedStart ? "#ecfeff" : "#111"}
                        strokeWidth={selectedStart ? 2 : 1}
                      >
                        <title>
                          {s.name}
                          {s.default ? "（默认开局起点）" : ""}
                        </title>
                      </circle>
                    </g>
                  );
                })}
              {object &&
                object.layer !== "locations" &&
                object.layer !== "starts" &&
                object.points.map(([x, y], i) => (
                  <circle
                    key={i}
                    cx={x}
                    cy={y}
                    r={m.width / 200 / camera.scale}
                    fill="#fff"
                    stroke="#0891b2"
                    strokeWidth={1.5}
                    vectorEffect="non-scaling-stroke"
                    data-vertex={i}
                    className={session ? "cursor-move" : undefined}
                    pointerEvents={
                      session &&
                      !busy &&
                      (object.layer === "walls" ||
                        object.layer === "doors" ||
                        object.layer === "regions")
                        ? "all"
                        : "none"
                    }
                  />
                ))}
              {tool === "region" && line.length >= 2 && (
                <polygon
                  points={(hover ? [...line, hover] : line).join(" ")}
                  fill="#38bdf833"
                  stroke="#38bdf8"
                  strokeWidth="2"
                  strokeDasharray="5 4"
                  vectorEffect="non-scaling-stroke"
                  pointerEvents="none"
                />
              )}
              {hover && tool === "wall" && line.length > 0 && (
                <polyline
                  points={[line[line.length - 1], hover].join(" ")}
                  fill="none"
                  stroke="#22d3ee"
                  strokeWidth="2"
                  strokeDasharray="5 4"
                  vectorEffect="non-scaling-stroke"
                  pointerEvents="none"
                />
              )}
              {tool === "wall" && line.length > 0 && (
                <polyline
                  points={line.join(" ")}
                  fill="none"
                  stroke="#22d3ee"
                  strokeWidth="3"
                  vectorEffect="non-scaling-stroke"
                />
              )}
              {(first ? [first.point] : line).map(([x, y], i) => (
                <circle
                  key={i}
                  cx={x}
                  cy={y}
                  r={m.width / 180 / camera.scale}
                  fill={tool === "region" ? "#38bdf8" : "#22d3ee"}
                  pointerEvents="none"
                />
              ))}
              {point && (
                <circle
                  pointerEvents="none"
                  cx={point[0]}
                  cy={point[1]}
                  r={m.width / 240}
                  fill="#fff"
                  stroke="#111"
                  vectorEffect="non-scaling-stroke"
                />
              )}
            </svg>
          </div>
          <div className="text-muted-foreground flex flex-wrap items-center gap-2 border-t px-3 py-2 text-xs">
            <span className="mr-auto">
              {tool === "wall"
                ? "Enter 完成墙线 · Esc 取消"
                : tool === "region"
                  ? "Enter 完成区域（至少 3 点）· Esc 取消"
                  : tool === "location"
                    ? "点击底图添加地点 · Esc 取消"
                    : "滚轮缩放 · 拖动平移"}
            </span>
            {point ? (
              <>
                <code>[{point.join(", ")}]</code>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={async () => {
                    try {
                      await navigator.clipboard.writeText(JSON.stringify(point));
                      setCopy("已复制");
                    } catch {
                      setCopy("请选中坐标复制");
                    }
                  }}
                >
                  复制坐标
                </Button>
                <span role="status">{copy}</span>
              </>
            ) : (
              <span>点击底图拾取像素坐标{isOverview ? "" : "并预览视野"}</span>
            )}
          </div>
        </div>
        <aside
          aria-label="地图属性"
          className="min-w-0 space-y-4 border-t p-3 @min-[48rem]:border-t-0 @min-[48rem]:border-l"
        >
          {session && panel === "relationships" ? (
            <>
              <label>
                上级地图{" "}
                <select
                  className="bg-background mt-1 w-full rounded-md border p-1.5"
                  disabled={busy || tool !== "select"}
                  value={m.parent ?? ""}
                  onChange={(e) => commit({ kind: "parent", parent: e.target.value || null })}
                >
                  <option value="">无（顶层地图）</option>
                  {hierarchy.map((candidate) => (
                    <option
                      key={candidate.id}
                      disabled={!candidate.chain.length || candidate.chain.includes(map.id)}
                      value={candidate.id}
                    >
                      {candidate.label} · {candidate.id}
                    </option>
                  ))}
                  {m.parent && !hierarchy.some((item) => item.id === m.parent) && (
                    <option disabled value={m.parent}>
                      {m.parent}（缺失）
                    </option>
                  )}
                </select>
              </label>

              <fieldset disabled={busy}>
                <MapConnections map={map} maps={maps} config={m} point={point} commit={commit} />
              </fieldset>
            </>
          ) : session && panel === "meta" ? (
            <MapMetaEditor
              key={`${m.name}:${m.description ?? ""}:${JSON.stringify(m.grid)}`}
              config={m}
              disabled={busy}
              commit={(edit) => commit(edit, objectKey)}
            />
          ) : (
            <>
              <fieldset className="flex flex-wrap gap-x-3 gap-y-2">
                <legend className="mb-2 flex items-center gap-1 font-medium">
                  <Layers className="size-4" />
                  可见图层
                </legend>
                {layerKeys.map((k) => (
                  <label key={k} className="flex items-center gap-1">
                    <input
                      type="checkbox"
                      checked={visible[k]}
                      onChange={(e) => setVisible({ ...visible, [k]: e.target.checked })}
                    />
                    {layers[k]}
                  </label>
                ))}
              </fieldset>
              {isOverview && (
                <div className="space-y-2 border-t pt-3">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="font-medium">固定地点（{m.locations.length}）</h3>
                    {session && (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy || draft}
                        onClick={() => chooseTool("location")}
                      >
                        <Plus />
                        添加
                      </Button>
                    )}
                  </div>
                  {m.locations.length === 0 ? (
                    <p className="text-muted-foreground text-xs">
                      暂无固定地点。
                      {session ? "点击“添加”后在画布放置坐标。" : "进入编辑后可新增地点。"}
                    </p>
                  ) : (
                    <ul className="max-h-40 space-y-1 overflow-auto">
                      {m.locations.map((loc, i) => {
                        const key = `locations[${i}]`;
                        const active = objectKey === key;
                        return (
                          <li key={loc.id}>
                            <button
                              type="button"
                              className={`flex w-full items-center justify-between gap-2 rounded-md border px-2 py-1 text-left text-xs ${
                                active
                                  ? "border-primary bg-primary/10 font-medium"
                                  : "hover:bg-muted/60"
                              }`}
                              onClick={() => {
                                setVisible((v) => ({ ...v, locations: true }));
                                setObjectKey(key);
                                setCamera((prev) => ({
                                  ...prev,
                                  x: loc.at[0] - m.width / 2 / prev.scale,
                                  y: loc.at[1] - m.height / 2 / prev.scale,
                                }));
                              }}
                            >
                              <span className="truncate">{loc.name}</span>
                              <span className="text-muted-foreground shrink-0 font-mono">
                                {loc.at[0]},{loc.at[1]}
                              </span>
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              )}
              <div className="space-y-2 border-t pt-3">
                <label htmlFor="map-inspect-object" className="block font-medium">
                  定位对象
                </label>
                <select
                  id="map-inspect-object"
                  aria-label="定位配置项"
                  className="bg-background w-full rounded border p-1"
                  value={object?.key ?? ""}
                  onChange={(e) => {
                    const item = objects.find((o) => o.key === e.target.value);
                    setObjectKey(e.target.value);
                    if (item) {
                      const [x, y] = item.points[0];
                      setCamera((prev) => ({
                        ...prev,
                        x: x - m.width / 2 / prev.scale,
                        y: y - m.height / 2 / prev.scale,
                      }));
                    }
                  }}
                >
                  <option value="">定位配置项…</option>
                  {objects
                    .filter((o) => visible[o.layer])
                    .map((o) => (
                      <option key={o.key} value={o.key}>
                        {o.name} · {o.key}
                      </option>
                    ))}
                </select>

                {object && (
                  <div className="space-y-2">
                    <p className="border-primary bg-primary/5 rounded-md border px-2 py-1.5 font-medium">
                      已选中 · {layers[object.layer]} · {object.name}
                    </p>
                    {!session ||
                    (object.layer !== "locations" &&
                      object.layer !== "regions" &&
                      object.layer !== "starts") ? (
                      <code className="text-muted-foreground block max-h-24 overflow-auto text-xs break-all">
                        {object.key} · {JSON.stringify(object.points)}
                      </code>
                    ) : null}
                    {session && tool === "select" && object.layer === "locations" && (
                      <LocationEditor
                        key={`${object.key}:${JSON.stringify(m.locations[object.index])}`}
                        index={object.index}
                        location={m.locations[object.index]}
                        config={m}
                        maps={maps}
                        currentMapId={map.id}
                        documents={documents}
                        documentTypes={documentTypes}
                        disabled={busy}
                        commit={(edit) => commit(edit, object.key)}
                        onDelete={deleteSelected}
                      />
                    )}
                    {session && tool === "select" && object.layer === "regions" && (
                      <RegionEditor
                        key={`${object.key}:${JSON.stringify(m.regions[object.index])}`}
                        index={object.index}
                        region={m.regions[object.index]}
                        config={m}
                        documents={documents}
                        disabled={busy}
                        commit={(edit) => commit(edit, object.key)}
                        onDelete={deleteSelected}
                      />
                    )}
                    {session && tool === "select" && object.layer === "starts" && (
                      <StartEditor
                        key={`${object.key}:${JSON.stringify(m.starts[object.index])}`}
                        index={object.index}
                        start={m.starts[object.index]}
                        otherDefaultOwner={otherDefaultOwner}
                        config={m}
                        disabled={busy}
                        commit={(edit) => commit(edit, object.key)}
                      />
                    )}
                    {session &&
                      tool === "select" &&
                      (object.layer === "walls" || object.layer === "doors") && (
                        <Button
                          size="sm"
                          variant="destructive"
                          disabled={busy}
                          onClick={deleteSelected}
                        >
                          删除所选（Delete）
                        </Button>
                      )}
                  </div>
                )}
              </div>
              <p className="text-muted-foreground border-t pt-3 text-xs break-all">
                {path}
                <br />
                {m.width} × {m.height} px ·{" "}
                {m.grid.type === "square"
                  ? `方格 ${m.grid.size}px/${m.grid.distance}${m.grid.unit}`
                  : `无网格 ${m.grid.pixelsPerUnit}px/${m.grid.unit}`}
              </p>
            </>
          )}
        </aside>
      </div>
    </section>
  );
}
