import type Konva from "konva";
import { useReducedMotion } from "motion/react";
import { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { Image as KonvaImage } from "react-konva";

import {
  clipPreviousFog,
  createFogLayers,
  fogCanvas,
  paintFogFrame,
  releaseFogCanvas,
} from "./map-fog";
import type { RoomMap } from "./map-model";

/** 小图、大图共用地形记忆；仅对主机已确认的新视野做淡入。 */
export function MapTerrain({
  map: { resource, view },
  image,
  maxResolution,
}: {
  map: RoomMap;
  image?: HTMLImageElement;
  maxResolution?: number;
}) {
  const node = useRef<Konva.Image>(null);
  const previous = useRef<
    { canvas: HTMLCanvasElement; image?: HTMLImageElement; id: string } | undefined
  >(undefined);
  const reducedMotion = useReducedMotion();
  const layers = useMemo(
    () => createFogLayers(resource, view, image, maxResolution),
    [resource, view.explored, view.visible, image, maxResolution],
  );

  // 离屏迷雾图层变更或卸载时及时清空像素缓冲，避免 2048px 离屏 Canvas 长期滞留显存。
  useEffect(() => {
    return () => {
      releaseFogCanvas(layers.memory);
      releaseFogCanvas(layers.visible);
    };
  }, [layers]);

  useEffect(() => {
    return () => {
      releaseFogCanvas(previous.current?.canvas);
      previous.current = undefined;
    };
  }, []);

  useLayoutEffect(() => {
    const canvas = fogCanvas(layers.memory.width, layers.memory.height);
    const old = previous.current;
    const animate =
      !reducedMotion &&
      old &&
      old.id === resource.id &&
      old.image === image &&
      old.canvas.width === canvas.width &&
      old.canvas.height === canvas.height;
    const clipped = animate ? clipPreviousFog(old.canvas, layers.visible) : undefined;
    if (old && old.canvas !== canvas) releaseFogCanvas(old.canvas);
    previous.current = { canvas, image, id: resource.id };
    node.current?.image(canvas);
    const draw = (progress: number) => {
      paintFogFrame(canvas, layers, clipped, progress);
      node.current?.getLayer()?.batchDraw();
    };
    draw(animate ? 0 : 1);
    if (!animate) {
      releaseFogCanvas(clipped);
      return;
    }
    const start = performance.now();
    let frame: number;
    const tick = (now: number) => {
      const progress = Math.min(1, (now - start) / 180);
      draw(1 - (1 - progress) ** 3);
      if (progress < 1) frame = requestAnimationFrame(tick);
      else releaseFogCanvas(clipped);
    };
    frame = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(frame);
      releaseFogCanvas(clipped);
    };
  }, [layers, image, resource.id, reducedMotion]);

  return (
    <KonvaImage ref={node} image={layers.memory} width={resource.width} height={resource.height} />
  );
}
