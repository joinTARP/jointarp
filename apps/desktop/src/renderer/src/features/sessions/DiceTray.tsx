import { cn } from "cn";
import { useLayoutEffect, memo, useEffect, useRef } from "react";
import { createPortal } from "react-dom";

import {
  HAND_RELEASE_DELAY_SEC,
  computeShakeHandPose,
  computeThrowHandPose,
  drawSilhouetteHand,
} from "./dice-hand";
import {
  CAMERA_DIR,
  CAMERA_DIST,
  TAU,
  add,
  clamp,
  dot,
  mapFaceLabels,
  normalize,
  playDiceImpact,
  primeDiceAudio,
  projectCamera,
  projectWorld,
  quatFromAxisAngle,
  quatMultiply,
  rawMeshFor,
  restQuatFor,
  rotateVecByQuat,
  sampleDieFrame,
  scale,
  sub,
  supportHeightFor,
  trayBoundsFor,
  uprightTwistForFace,
  worldToCamera,
  type DieSpec,
  type Face,
  type Quat,
  type ThrowSimulation,
  type TrayBounds,
  type Vec3,
} from "./dice-physics";

/** waiting：待掷静置，shaking：蓄力摇晃，throwing：从卡片外抛入翻滚弹跳，settled：展示结果。 */
export type DiceTrayPhase = "waiting" | "shaking" | "throwing" | "settled";

interface SettledDieState {
  pos: Vec3;
  quat: Quat;
  labels: string[];
  winFaceIndex: number;
  faceUpTwist: number;
}

interface Ripple {
  x: number;
  z: number;
  started: number;
  strength: number;
  kind: "floor" | "wall" | "die";
}

type DiceSimModule = typeof import("./dice-physics-sim");
let loadedDiceSim: DiceSimModule | null = null;
let loadingDiceSim: Promise<DiceSimModule> | null = null;

function preloadDiceSim(): Promise<DiceSimModule> {
  if (loadedDiceSim) return Promise.resolve(loadedDiceSim);
  loadingDiceSim ??= import("./dice-physics-sim")
    .then((mod) => {
      loadedDiceSim = mod;
      return mod;
    })
    .catch((error) => {
      loadingDiceSim = null;
      throw error;
    });
  return loadingDiceSim;
}

export const DiceTray = memo(function DiceTray({
  sides,
  count,
  values,
  phase,
  interactive,
  onTriggerRoll,
  onSettled,
  className,
}: {
  sides: number;
  count: number;
  values?: readonly number[];
  phase: DiceTrayPhase;
  interactive?: boolean;
  onTriggerRoll?: () => void;
  onSettled?: () => void;
  className?: string;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const localCanvasRef = useRef<HTMLCanvasElement>(null);
  const overlayCanvasRef = useRef<HTMLCanvasElement>(null);
  const callbackRef = useRef(onSettled);
  useLayoutEffect(() => {
    callbackRef.current = onSettled;
  });
  // 记住刚投完的自然物理停稳位置，切回本地 Canvas 时实现零跳变衔接
  const settledRef = useRef<{
    key: string;
    trayWidth: number;
    trayHeight: number;
    dice: SettledDieState[];
    glintStarted: number;
  } | null>(null);
  const hoveredRef = useRef(false);
  const hoverAmountRef = useRef(0);
  // 记录 shaking 阶段把预览骰子收进手心的进度，避免 RPC 极快返回时闪断消失
  const pickupRef = useRef<{ progress: number; entrySide: 1 | -1 }>({
    progress: 0,
    entrySide: 1,
  });
  const wakeRef = useRef<(() => void) | null>(null);

  const valueKey = values?.join(",") ?? "";
  const stateKey = `${sides}:${count}:${valueKey}`;
  const showOverlay = phase === "throwing" || phase === "shaking";

  useEffect(() => {
    const container = containerRef.current;
    const localCanvas = localCanvasRef.current;
    const localCtx = localCanvas?.getContext("2d");
    if (!container || !localCanvas || !localCtx) return;

    const specs = createSpecs(sides, count, values);
    const meshes = specs.map((spec) => rawMeshFor(spec.sides));
    const preference = window.matchMedia("(prefers-reduced-motion: reduce)");
    let started = performance.now();

    let disposed = false;
    let frame = 0;
    let settledSent = false;
    let dark = false;
    let width = 0;
    let height = 0;
    let tray: TrayBounds = trayBoundsFor(320, 136, specs.length);
    let sim: ThrowSimulation | null = null;
    let simLoading = false;
    let nextImpactIdx = 0;
    const ripples: Ripple[] = [];
    let shakeEnergy = 0;
    let shakeDirX = 0;
    let shakeDirY = 0;

    // 仅当界面出现待掷/摇骰骰子时预热 cannon-es，避免未掷骰房间加载 79 KB 物理引擎。
    if (phase === "waiting" || phase === "shaking") void preloadDiceSim();

    const getStaticSettled = (): SettledDieState[] => {
      if (
        phase === "settled" &&
        settledRef.current &&
        settledRef.current.key === stateKey &&
        Math.abs(settledRef.current.trayWidth - width) < 24 &&
        Math.abs(settledRef.current.trayHeight - height) < 24
      ) {
        return settledRef.current.dice;
      }
      return layoutRestDice(specs, tray, phase);
    };

    const resolveEntrySide = (): 1 | -1 => {
      const rect = container.getBoundingClientRect();
      const rightSpace = window.innerWidth - rect.right;
      const leftSpace = rect.left;
      // 优先从卡片右侧外部投进托盘；若贴近右边缘则改从左侧飞入
      return rightSpace >= 100 || rightSpace >= leftSpace ? 1 : -1;
    };

    const prepareThrow = () => {
      if (loadedDiceSim) {
        const entrySide = resolveEntrySide();
        sim = loadedDiceSim.simulateThrow(specs, tray, {
          entrySide,
          releaseDelay: HAND_RELEASE_DELAY_SEC,
        });
        nextImpactIdx = 0;
        ripples.length = 0;
        shakeEnergy = 0;
        return;
      }
      if (simLoading) return;
      simLoading = true;
      void preloadDiceSim().then((mod) => {
        simLoading = false;
        if (disposed || sim) return;
        const entrySide = resolveEntrySide();
        sim = mod.simulateThrow(specs, tray, {
          entrySide,
          releaseDelay: HAND_RELEASE_DELAY_SEC,
        });
        started = performance.now();
        nextImpactIdx = 0;
        ripples.length = 0;
        shakeEnergy = 0;
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(render);
      });
    };
    const throwingStartPickup = pickupRef.current.progress;
    if (phase === "waiting") {
      pickupRef.current.progress = 0;
    }

    const resizeCanvas = (canvas: HTMLCanvasElement, w: number, h: number) => {
      const dpr = Math.min(window.devicePixelRatio || 1, 3);
      const targetW = Math.max(1, Math.round(w * dpr));
      const targetH = Math.max(1, Math.round(h * dpr));
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }
      const ctx = canvas.getContext("2d");
      ctx?.setTransform(dpr, 0, 0, dpr, 0, 0);
      return ctx;
    };

    const render = (now: number) => {
      const elapsedSec = Math.max(0, (now - started) / 1000);
      const reduced = preference.matches;

      // ---- 投掷阶段：在全屏透明 Portal 画布破框绘制（从卡片外面飞入托盘） ----
      if (phase === "throwing" && !reduced && sim) {
        localCtx.clearRect(0, 0, width, height);
        // 若此前 shaking 极短（本地/快速返回），在手未张开前的 ~90ms 内平滑把预览骰子收尾收进手心，绝不闪断
        if (throwingStartPickup < 1 && elapsedSec < sim.releaseTime) {
          const remain = 1 - throwingStartPickup;
          const tail = clamp(elapsedSec / Math.max(0.05, sim.releaseTime * 0.85), 0, 1);
          const p = clamp(throwingStartPickup + remain * tail, 0, 1);
          pickupRef.current.progress = p;
          if (p < 0.99) {
            drawPickupPreviewDice(
              localCtx,
              layoutRestDice(specs, tray, "waiting"),
              meshes,
              specs,
              width / 2,
              height / 2,
              tray.unitPx,
              sim.entrySide,
              p,
              dark,
            );
          }
        } else {
          pickupRef.current.progress = 1;
        }
        const overlay = overlayCanvasRef.current;
        const rect = container.getBoundingClientRect();
        const inViewport =
          rect.width > 0 &&
          rect.height > 0 &&
          rect.bottom > -120 &&
          rect.top < window.innerHeight + 120;

        const progress = Math.min(elapsedSec / sim.duration, 1);
        const moving = progress < 1;

        // 触发到达时间点的物理碰撞（音效 + 涟漪 + 托盘微震）
        while (
          nextImpactIdx < sim.impacts.length &&
          sim.impacts[nextImpactIdx]!.time <= elapsedSec
        ) {
          const impact = sim.impacts[nextImpactIdx]!;
          nextImpactIdx += 1;
          if (inViewport) {
            playDiceImpact(impact.kind, impact.strength);
            if (impact.kind === "floor" || impact.kind === "wall") {
              ripples.push({
                x: impact.x,
                z: impact.z,
                started: now,
                strength: impact.strength,
                kind: impact.kind,
              });
            }
            if (impact.strength > 0.28) {
              shakeEnergy = Math.min(1, shakeEnergy + impact.strength * 0.72);
              shakeDirX = impact.kind === "wall" ? -sim.entrySide : (Math.random() - 0.5) * 0.7;
              shakeDirY = impact.kind === "floor" ? 1 : 0.45;
            }
          }
        }

        // 施加极克制的托盘砸击微震，增强硬质骰子落盒的重量感
        if (shakeEnergy > 0.01) {
          const amp = shakeEnergy * 2.2;
          const phaseOsc = Math.sin(now * 0.085);
          container.style.transform = `translate3d(${(shakeDirX * amp * phaseOsc).toFixed(2)}px, ${(shakeDirY * amp * Math.abs(phaseOsc)).toFixed(2)}px, 0)`;
          shakeEnergy *= 0.82;
        } else if (container.style.transform) {
          container.style.transform = "";
        }

        if (overlay && inViewport) {
          const vw = window.innerWidth;
          const vh = window.innerHeight;
          const overlayCtx = resizeCanvas(overlay, vw, vh);
          if (overlayCtx) {
            overlayCtx.clearRect(0, 0, vw, vh);
            const originX = rect.left + rect.width / 2;
            const originY = rect.top + rect.height / 2;

            // 先在托盘区域内绘制落地冲击涟漪
            drawRipples(overlayCtx, ripples, now, originX, originY, tray.unitPx, rect, dark);

            // 按相机深度从远到近排序绘制骰子，保证多骰遮挡关系正确
            const drawables = sim.dice
              .map((die, index) => {
                const sample = sampleDieFrame(die.frames, sim!.fps, elapsedSec);
                const camCenter = worldToCamera(sample.pos);
                return { die, index, sample, depth: camCenter[2] };
              })
              .filter((item) => item.sample.visible)
              .sort((a, b) => a.depth - b.depth);

            // 阴影先画在最底层，防止高空骰子阴影盖住另一颗已落地的骰子本体
            for (const { sample, index } of drawables) {
              drawDieShadow(
                overlayCtx,
                meshes[index]!,
                sample.pos,
                originX,
                originY,
                tray.unitPx,
                dark,
              );
            }

            // 极简剪影手：与第一颗骰子出生点精准对齐，张手瞬间放出骰子并丝滑退场
            const releaseProj = projectWorld(sim.releaseOrigin, tray.unitPx);
            const handPose = computeThrowHandPose({
              elapsedSec,
              releaseTimeSec: sim.releaseTime,
              releaseScreenX: originX + releaseProj.x,
              releaseScreenY: originY + releaseProj.y,
              unitPx: tray.unitPx,
              entrySide: sim.entrySide,
            });
            if (handPose) drawSilhouetteHand(overlayCtx, handPose, dark);

            // 临近落定的最后 0.18s 平滑建立主次焦点，避免切回本地 Canvas 时突闪
            const focusStrength = clamp((elapsedSec - (sim.duration - 0.18)) / 0.18, 0, 1);

            for (const { die, sample, index } of drawables) {
              drawDieBody(
                overlayCtx,
                meshes[index]!,
                die.labels,
                specs[index]!,
                sample.pos,
                sample.quat,
                die.winFaceIndex,
                die.faceUpTwist,
                originX,
                originY,
                tray.unitPx,
                dark,
                0,
                focusStrength,
              );
            }
          }
        }

        if (!moving && !settledSent) {
          settledSent = true;
          container.style.transform = "";
          settledRef.current = {
            key: stateKey,
            trayWidth: width,
            trayHeight: height,
            glintStarted: now,
            dice: sim.dice.map((d) => ({
              pos: d.finalPos,
              quat: d.finalQuat,
              labels: d.labels,
              winFaceIndex: d.winFaceIndex,
              faceUpTwist: d.faceUpTwist,
            })),
          };
          callbackRef.current?.();
          return;
        }
        if (moving) frame = requestAnimationFrame(render);
        return;
      }

      // 降级（prefers-reduced-motion）直接落定
      if (phase === "throwing" && reduced && !settledSent) {
        settledSent = true;
        callbackRef.current?.();
      }

      // ---- 非投掷阶段（waiting / shaking / settled）：托盘内本地 Canvas 绘制 ----
      if (container.style.transform) container.style.transform = "";
      localCtx.clearRect(0, 0, width, height);
      const originX = width / 2;
      const originY = height / 2;
      const baseDice = getStaticSettled();

      const glintAge =
        phase === "settled" &&
        !reduced &&
        settledRef.current?.key === stateKey &&
        settledRef.current.glintStarted > 0
          ? (now - settledRef.current.glintStarted) / 1000
          : 99;
      const glintProgress = glintAge < 0.42 ? glintAge / 0.42 : 0;

      if (phase === "shaking" && !reduced) {
        // 顺滑朝手的方向拾起收走并淡出，不做原地高频抽搐
        const entrySide = resolveEntrySide();
        const pickupProgress = clamp(elapsedSec / 0.14, 0, 1);
        pickupRef.current = { progress: pickupProgress, entrySide };
        if (pickupProgress < 0.99) {
          drawPickupPreviewDice(
            localCtx,
            baseDice,
            meshes,
            specs,
            originX,
            originY,
            tray.unitPx,
            entrySide,
            pickupProgress,
            dark,
          );
        }

        const overlay = overlayCanvasRef.current;
        const rect = container.getBoundingClientRect();
        if (
          overlay &&
          rect.width > 0 &&
          rect.height > 0 &&
          rect.bottom > 0 &&
          rect.top < window.innerHeight
        ) {
          const vw = window.innerWidth;
          const vh = window.innerHeight;
          const overlayCtx = resizeCanvas(overlay, vw, vh);
          if (overlayCtx) {
            overlayCtx.clearRect(0, 0, vw, vh);
            const shakeHand = computeShakeHandPose({
              elapsedSec,
              trayRect: rect,
              unitPx: tray.unitPx,
              entrySide,
            });
            drawSilhouetteHand(overlayCtx, shakeHand, dark);
          }
        }
        frame = requestAnimationFrame(render);
        return;
      }

      // 平滑逼近 hover 浮起系数，避免鼠标进出瞬间突跳
      const hoverTarget = phase === "waiting" && interactive && hoveredRef.current ? 1 : 0;
      const hoverDiff = hoverTarget - hoverAmountRef.current;
      hoverAmountRef.current =
        Math.abs(hoverDiff) < 0.01 ? hoverTarget : hoverAmountRef.current + hoverDiff * 0.22;
      const hoverAmount = reduced ? 0 : hoverAmountRef.current;

      const poses = baseDice.map((item) => {
        if (reduced || phase === "settled" || hoverAmount <= 0.001) return { ...item };
        // waiting 悬停时仅做丝滑轻抬，零高频晃动
        return {
          ...item,
          pos: [item.pos[0], item.pos[1] + hoverAmount * 0.13, item.pos[2]] as Vec3,
        };
      });

      const ordered = poses
        .map((pose, index) => ({ pose, index, depth: worldToCamera(pose.pos)[2] }))
        .sort((a, b) => a.depth - b.depth);

      for (const { pose, index } of ordered) {
        drawDieShadow(localCtx, meshes[index]!, pose.pos, originX, originY, tray.unitPx, dark);
      }

      for (const { pose, index } of ordered) {
        drawDieBody(
          localCtx,
          meshes[index]!,
          pose.labels,
          specs[index]!,
          pose.pos,
          pose.quat,
          pose.winFaceIndex,
          pose.faceUpTwist,
          originX,
          originY,
          tray.unitPx,
          dark,
          glintProgress,
          1,
        );
      }

      const keepLooping =
        !reduced &&
        ((phase === "waiting" && Math.abs(hoverTarget - hoverAmountRef.current) > 0.005) ||
          (phase === "settled" && glintProgress > 0 && glintProgress < 1));
      if (keepLooping) frame = requestAnimationFrame(render);
    };

    wakeRef.current = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(render);
    };

    const refresh = () => {
      cancelAnimationFrame(frame);
      width = container.clientWidth;
      height = container.clientHeight;
      dark = document.documentElement.classList.contains("dark");
      resizeCanvas(localCanvas, width, height);
      tray = trayBoundsFor(width, height, specs.length);
      if (phase === "throwing" && !sim && !preference.matches) {
        prepareThrow();
      }
      render(performance.now());
    };

    const resize = new ResizeObserver(refresh);
    resize.observe(container);
    const theme = new MutationObserver(refresh);
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    preference.addEventListener("change", refresh);
    refresh();

    return () => {
      disposed = true;
      wakeRef.current = null;
      cancelAnimationFrame(frame);
      container.style.transform = "";
      resize.disconnect();
      theme.disconnect();
      preference.removeEventListener("change", refresh);
    };
  }, [count, interactive, phase, sides, stateKey, valueKey]);

  const handleClick = () => {
    if (!interactive || !onTriggerRoll) return;
    primeDiceAudio();
    onTriggerRoll();
  };

  return (
    <div
      ref={containerRef}
      onClick={handleClick}
      onMouseEnter={() => {
        if (!interactive) return;
        hoveredRef.current = true;
        wakeRef.current?.();
      }}
      onMouseLeave={() => {
        if (!hoveredRef.current) return;
        hoveredRef.current = false;
        wakeRef.current?.();
      }}
      title={interactive ? "点击掷骰" : undefined}
      className={cn(
        "relative h-[8.25rem] min-w-0 flex-1 select-none rounded-xl transition-shadow",
        "shadow-[inset_0_2px_10px_rgba(0,0,0,0.06)] dark:shadow-[inset_0_2px_14px_rgba(0,0,0,0.42)]",
        interactive && "cursor-pointer hover:ring-1 hover:ring-inset hover:ring-primary/35",
        className,
      )}
    >
      <canvas ref={localCanvasRef} className="block size-full" aria-hidden="true" />
      {showOverlay && typeof document !== "undefined"
        ? createPortal(
            <canvas
              ref={overlayCanvasRef}
              className="pointer-events-none fixed inset-0 z-50 block size-full"
              aria-hidden="true"
            />,
            document.body,
          )
        : null}
    </div>
  );
});

// ---------- 静态排布与导出兼容 API ----------

function createSpecs(sides: number, count: number, values?: readonly number[]): DieSpec[] {
  if (sides !== 100)
    return Array.from({ length: count }, (_, index) => ({ sides, value: values?.[index] }));
  return Array.from({ length: count }, (_, index) => [
    { sides: 10, digit: "tens" as const, value: values?.[index] },
    { sides: 10, digit: "units" as const, value: values?.[index] },
  ]).flat();
}

function layoutRestDice(
  specs: readonly DieSpec[],
  tray: TrayBounds,
  phase: DiceTrayPhase,
): SettledDieState[] {
  const count = specs.length;
  const cols = count <= 4 ? count : Math.ceil(Math.sqrt(count * 1.6));
  const rows = Math.ceil(count / cols);
  const spacingX = Math.min(2.35, (tray.halfX * 1.72) / Math.max(1, cols));
  const spacingZ = Math.min(2.1, (tray.halfZ * 1.55) / Math.max(1, rows));

  return specs.map((spec, index) => {
    const row = Math.floor(index / cols);
    const rowCount = Math.min(cols, count - row * cols);
    const col = index % cols;
    const x = (col - (rowCount - 1) / 2) * spacingX;
    const z = (row - (rows - 1) / 2) * spacingZ;
    const y = supportHeightFor(spec.sides);
    // 给静态排列极微小的错落偏航角，消除呆板的排排坐感
    const yaw = ((index % 2 ? 1 : -1) * 0.08 + ((index * 13) % 7) * 0.015) * (count > 1 ? 1 : 0.7);
    const faces = rawMeshFor(spec.sides);
    const preview = spec.digit
      ? 42
      : spec.sides - ((index + (spec.sides === 6 ? 1 : 0)) % spec.sides);
    const val = phase === "settled" ? (spec.value ?? preview) : preview;
    // 打散静态排布的获胜面索引，避免多颗同面数骰子露出整齐划一的相同邻面数字
    const winFaceIndex = index % faces.length;
    const labels = mapFaceLabels(spec.sides, val, spec.digit, winFaceIndex, faces.length);
    const quat = restQuatFor(spec.sides, winFaceIndex, yaw);
    return {
      pos: [x, y, z],
      quat,
      labels,
      winFaceIndex,
      faceUpTwist: uprightTwistForFace(faces[winFaceIndex]!, quat),
    };
  });
}

/** 兼容导出：验证各面数在落定时只有结果面正对玩家且其余面刻字不重复。 */
export function dieFor({ sides, digit, value }: DieSpec, index: number, phase: DiceTrayPhase) {
  const base = rawMeshFor(sides);
  const front = base[0]!;
  // 把第一个面旋转到 +Z 朝向，与既有测试断言（normal[2] 最大为正面）保持一致
  const alignFront = (p: Vec3): Vec3 => [
    dot(p, front.right),
    dot(p, front.up),
    dot(p, front.normal),
  ];
  const faces = alignFaces(base, alignFront);
  const preview = digit ? 42 : sides - ((index + (sides === 6 ? 1 : 0)) % sides);
  const labels = faceLabelsFor(sides, preview, digit, phase, 0, 0, faces.length);
  const result = faceLabelsFor(sides, value ?? preview, digit, phase, 0, 0, faces.length);
  if (sides !== faces.length) return { faces, labels: result };
  const target = faces[labels.indexOf(result[0]!)];
  if (!target || target === faces[0]) return { faces, labels };
  const f0 = faces[0]!;
  const align = (p: Vec3) =>
    add(
      add(scale(f0.right, dot(p, target.right)), scale(f0.up, dot(p, target.up))),
      scale(f0.normal, dot(p, target.normal)),
    );
  return { faces: alignFaces(faces, align), labels };
}

export function faceLabelsFor(
  sides: number,
  value: number | undefined,
  digit: "tens" | "units" | undefined,
  _phase: DiceTrayPhase,
  _local: number,
  frontIndex: number,
  faceCount: number,
) {
  return mapFaceLabels(sides, value, digit, frontIndex, faceCount);
}

function alignFaces(faces: Face[], align: (p: Vec3) => Vec3): Face[] {
  return faces.map((face) => ({
    points: face.points.map(align),
    center: align(face.center),
    normal: align(face.normal),
    right: align(face.right),
    up: align(face.up),
    inset: face.inset,
  }));
}

// ---------- Canvas 2D 多面体与阴影渲染（保留原建模质感，升级为真 3D 透视投影） ----------

/** 预览骰子顺滑朝手掌方向收起并淡出（替代原地抽搐，衔接手从卡片外抛回）。 */
function drawPickupPreviewDice(
  ctx: CanvasRenderingContext2D,
  baseDice: readonly SettledDieState[],
  meshes: readonly Face[][],
  specs: readonly DieSpec[],
  originX: number,
  originY: number,
  unitPx: number,
  entrySide: 1 | -1,
  progress: number,
  dark: boolean,
) {
  const ease = progress * progress;
  const fade = clamp(1 - progress ** 1.4, 0, 1);
  if (fade <= 0.01) return;

  const lifted = baseDice.map((item, index) => {
    const pos: Vec3 = [
      item.pos[0] + entrySide * ease * 2.4,
      item.pos[1] + ease * 1.5,
      item.pos[2] - ease * 0.35,
    ];
    const tilt = quatFromAxisAngle([0.2, 0.3, -entrySide], ease * 0.55);
    return {
      pose: { ...item, pos, quat: quatMultiply(tilt, item.quat) },
      index,
      depth: worldToCamera(pos)[2],
    };
  });
  lifted.sort((a, b) => a.depth - b.depth);

  ctx.save();
  ctx.globalAlpha = fade;
  for (const { pose, index } of lifted) {
    drawDieShadow(ctx, meshes[index]!, pose.pos, originX, originY, unitPx, dark);
  }
  for (const { pose, index } of lifted) {
    drawDieBody(
      ctx,
      meshes[index]!,
      pose.labels,
      specs[index]!,
      pose.pos,
      pose.quat,
      pose.winFaceIndex,
      pose.faceUpTwist,
      originX,
      originY,
      unitPx,
      dark,
      0,
      1 - progress * 0.6,
    );
  }
  ctx.restore();
}

function drawRipples(
  ctx: CanvasRenderingContext2D,
  ripples: Ripple[],
  now: number,
  originX: number,
  originY: number,
  unitPx: number,
  clipRect: DOMRect,
  dark: boolean,
) {
  ctx.save();
  ctx.beginPath();
  ctx.rect(clipRect.left, clipRect.top, clipRect.width, clipRect.height);
  ctx.clip();
  for (let i = ripples.length - 1; i >= 0; i--) {
    const r = ripples[i]!;
    const age = (now - r.started) / 280;
    if (age >= 1) {
      ripples.splice(i, 1);
      continue;
    }
    const p = projectWorld([r.x, 0.02, r.z], unitPx);
    const radiusX = unitPx * (0.45 + age * (0.95 + r.strength * 0.55));
    const radiusY = radiusX * 0.56;
    const alpha = (1 - age) * (1 - age) * r.strength * (dark ? 0.24 : 0.16);
    ctx.strokeStyle = dark ? `rgba(255,255,255,${alpha})` : `rgba(30,41,59,${alpha})`;
    ctx.lineWidth = Math.max(1, (1 - age) * 1.8);
    ctx.beginPath();
    ctx.ellipse(originX + p.x, originY + p.y, radiusX, radiusY, 0, 0, TAU);
    ctx.stroke();
  }
  ctx.restore();
}

function drawDieShadow(
  ctx: CanvasRenderingContext2D,
  faces: Face[],
  pos: Vec3,
  originX: number,
  originY: number,
  unitPx: number,
  dark: boolean,
) {
  const supportY = Math.abs(dot(faces[0]!.center, faces[0]!.normal));
  const clearance = Math.max(0, pos[1] - supportY);
  // 右上方主光：越高时阴影越向右下方偏移、越扩散且越淡，砸地瞬间收紧变实
  const shadowWorld: Vec3 = [pos[0] + clearance * 0.16, 0, pos[2] + clearance * 0.14];
  const projected = projectWorld(shadowWorld, unitPx);
  const spread = (0.96 + clearance * 0.15) * projected.scale * unitPx;
  const rx = spread * 0.98;
  const ry = spread * 0.66;
  const alpha = (dark ? 0.62 : 0.28) / (1 + clearance * 0.72);
  if (alpha < 0.015) return;

  ctx.save();
  ctx.translate(originX + projected.x, originY + projected.y);
  ctx.scale(rx, ry);
  const grad = ctx.createRadialGradient(0, 0, 0.12, 0, 0, 1);
  grad.addColorStop(0, `rgba(0,0,0,${alpha})`);
  grad.addColorStop(0.65, `rgba(0,0,0,${alpha * 0.42})`);
  grad.addColorStop(1, "rgba(0,0,0,0)");
  ctx.fillStyle = grad;
  ctx.fillRect(-1, -1, 2, 2);
  ctx.restore();
}

function drawDieBody(
  ctx: CanvasRenderingContext2D,
  faces: Face[],
  labels: string[],
  { sides, digit }: DieSpec,
  pos: Vec3,
  quat: Quat,
  winFaceIndex: number,
  faceUpTwist: number,
  originX: number,
  originY: number,
  unitPx: number,
  dark: boolean,
  glintProgress: number,
  focusStrength: number,
) {
  const cube = sides === 6;
  const kite = sides === 10;

  // 相机中心在世界空间中的位置，用于精确背面剔除（与透视投影完全一致）
  const camPosWorld = scale(CAMERA_DIR, CAMERA_DIST);

  const visible = faces
    .map((face, index) => {
      const normalWorld = rotateVecByQuat(face.normal, quat);
      const centerWorld = add(pos, rotateVecByQuat(face.center, quat));
      const toCam = normalize(sub(camPosWorld, centerWorld));
      const facing = dot(normalWorld, toCam);
      const centerCam = worldToCamera(centerWorld);
      return { face, index, normalWorld, centerWorld, centerCam, facing };
    })
    .filter(({ facing }) => facing > 0.001)
    .sort((a, b) => a.centerCam[2] - b.centerCam[2]);

  if (!visible.length) return;

  const projectPoint = (worldPoint: Vec3): [number, number] => {
    const p = projectCamera(worldToCamera(worldPoint), unitPx);
    return [originX + p.x, originY + p.y];
  };

  const polygons = visible.map(({ face }) =>
    face.points.map((pt) => projectPoint(add(pos, rotateVecByQuat(pt, quat)))),
  );
  const hull = silhouette(polygons.flat());
  if (hull.length < 3) return;

  ctx.save();
  // 外轮廓倒圆角剪裁，保留原硬质多面体圆润边缘
  ctx.beginPath();
  const last = hull.at(-1)!;
  ctx.moveTo((last[0] + hull[0]![0]) / 2, (last[1] + hull[0]![1]) / 2);
  for (const [i, [x, y]] of hull.entries()) {
    const prev = hull[(i + hull.length - 1) % hull.length]!;
    const next = hull[(i + 1) % hull.length]!;
    const round = cube ? 0.16 : 0.055;
    ctx.lineTo(x + (prev[0] - x) * round, y + (prev[1] - y) * round);
    ctx.quadraticCurveTo(x, y, x + (next[0] - x) * round, y + (next[1] - y) * round);
  }
  ctx.closePath();
  ctx.clip();
  ctx.fillStyle = dark ? "#51555e" : "#373b42";
  ctx.fill();

  const dieProj = projectWorld(pos, unitPx);
  const screenRadius = Math.max(8, dieProj.scale * unitPx);

  for (const [i, { face, index, normalWorld, centerWorld, facing }] of visible.entries()) {
    const points = polygons[i]!;
    // 将法线转到相机空间计算光照，保持与原明暗风格一致的立体质感
    const [nx, ny, nz] = worldToCamera(normalWorld);
    const light = -nx * 0.42 + ny * 0.62 + nz * 0.66;
    const tone = clamp((dark ? 28 : 19) + light * 17 + (digit === "tens" ? 3 : 0), 10, 62);

    const cx = originX + dieProj.x;
    const cy = originY + dieProj.y;
    const material = ctx.createLinearGradient(
      cx - screenRadius * 0.45,
      cy - screenRadius * 0.9,
      cx + screenRadius * 0.45,
      cy + screenRadius * 0.9,
    );
    material.addColorStop(0, `hsl(220 7% ${tone + 9}%)`);
    material.addColorStop(0.55, `hsl(220 6% ${tone}%)`);
    material.addColorStop(1, `hsl(220 7% ${Math.max(6, tone - 7)}%)`);

    ctx.beginPath();
    ctx.moveTo(points[0]![0], points[0]![1]);
    for (let k = 1; k < points.length; k++) ctx.lineTo(points[k]![0], points[k]![1]);
    ctx.closePath();
    ctx.fillStyle = material;
    ctx.fill();

    ctx.save();
    ctx.clip();
    if (cube) {
      let signedArea = 0;
      for (let j = 0; j < points.length; j++) {
        const [x1, y1] = points[j]!;
        const [x2, y2] = points[(j + 1) % points.length]!;
        signedArea += x1 * y2 - x2 * y1;
      }
      const inward = signedArea >= 0 ? 1 : -1;
      for (const [j, [x, y]] of points.entries()) {
        const [x2, y2] = points[(j + 1) % points.length]!;
        const size = Math.hypot(x2 - x, y2 - y);
        if (size < 0.5) continue;
        // 指向多边形内侧的单位法向（兼容屏幕坐标系正负绕序）
        const dx = (inward * (y - y2)) / size;
        const dy = (inward * (x2 - x)) / size;
        const width = (0.025 + 0.055 * facing) * screenRadius;
        const bevel = ctx.createLinearGradient(x, y, x + dx * width, y + dy * width);
        const strength = clamp(0.17 + 0.075 * (dx - dy), 0.06, 0.28);
        bevel.addColorStop(0, `rgba(255,255,255,${strength})`);
        bevel.addColorStop(0.35, `rgba(255,255,255,${strength * 0.32})`);
        bevel.addColorStop(1, "rgba(255,255,255,0)");
        ctx.fillStyle = bevel;
        ctx.fill();
      }
    } else {
      const edge = ctx.createLinearGradient(
        cx - screenRadius * 0.35,
        cy - screenRadius * 0.8,
        cx + screenRadius * 0.35,
        cy + screenRadius * 0.8,
      );
      edge.addColorStop(0, "rgba(255,255,255,.42)");
      edge.addColorStop(1, "rgba(255,255,255,.1)");
      ctx.strokeStyle = edge;
      ctx.lineWidth = Math.max(0.7, 0.018 * screenRadius);
      ctx.stroke();
    }

    // 落定瞬间在结果面上扫过一道克制的镜面微光
    if (glintProgress > 0 && glintProgress < 1 && index === winFaceIndex) {
      const sweep = (glintProgress * 2.6 - 1.3) * screenRadius;
      const glint = ctx.createLinearGradient(
        cx + sweep - screenRadius * 0.5,
        cy - screenRadius * 0.5,
        cx + sweep + screenRadius * 0.5,
        cy + screenRadius * 0.5,
      );
      const peak = Math.sin(glintProgress * Math.PI) * 0.28;
      glint.addColorStop(0, "rgba(255,255,255,0)");
      glint.addColorStop(0.5, `rgba(255,255,255,${peak})`);
      glint.addColorStop(1, "rgba(255,255,255,0)");
      ctx.fillStyle = glint;
      ctx.fill();
    }

    // 刻字或圆点：在世界坐标用数值切线做精准透视贴面投影
    const threshold = cube ? 0.19 : kite ? 0.28 : 0.18;
    const opaque = cube || faces.length === 4 ? 0.76 : 0.92;
    const alpha = clamp((facing - threshold) / (opaque - threshold), 0, 1);
    if (alpha > 0) {
      const baseRight = rotateVecByQuat(face.right, quat);
      const baseUp = rotateVecByQuat(face.up, quat);
      const label = labels[index]!;
      const dots = cube && pips[Number(label)];
      // 仅对数字刻字在获胜面上应用旋正角，确保停稳后数字端正易读；d6 圆点保持贴合正方形棱
      const twist = !dots && index === winFaceIndex ? faceUpTwist : 0;
      const cosT = Math.cos(twist);
      const sinT = Math.sin(twist);
      const rightWorld = twist ? sub(scale(baseRight, cosT), scale(baseUp, sinT)) : baseRight;
      const upWorld = twist ? add(scale(baseUp, cosT), scale(baseRight, sinT)) : baseUp;

      const placeAt = (worldP: Vec3) => {
        const eps = 0.02;
        const [x0, y0] = projectPoint(worldP);
        const [xr, yr] = projectPoint(add(worldP, scale(rightWorld, eps)));
        const [xu, yu] = projectPoint(add(worldP, scale(upWorld, eps)));
        const rx = (xr - x0) / eps;
        const ry = (yr - y0) / eps;
        const ux = (xu - x0) / eps;
        const uy = (yu - y0) / eps;
        // 局部 Canvas +X 映射至 rightWorld，+Y 向下映射至 -upWorld
        ctx.transform(rx, ry, -ux, -uy, x0, y0);
      };

      const baseAlpha = cube ? alpha ** 1.2 : kite ? alpha ** 2.1 : alpha ** 1.9;
      const isWin = index === winFaceIndex;
      // 落定后结果面保持满对比度清晰可读，非结果邻面柔和压暗避免抢镜（例如 d20 正前邻面反超）
      const finalAlpha = isWin
        ? baseAlpha + (1 - baseAlpha) * focusStrength
        : baseAlpha * (1 - focusStrength * (cube ? 0.55 : 0.72));
      ctx.globalAlpha = clamp(finalAlpha, 0, 1);
      if (dots) {
        const radius = dots.length === 1 ? 0.14 : 0.106;
        for (const [dx, dy] of dots) {
          ctx.save();
          const pipWorld = add(
            centerWorld,
            add(scale(rightWorld, dx * 0.305), scale(upWorld, -dy * 0.305)),
          );
          placeAt(pipWorld);
          const enamel = ctx.createLinearGradient(0, -radius, 0, radius);
          enamel.addColorStop(0, "#a1a5ad");
          enamel.addColorStop(0.32, "#ebedf1");
          enamel.addColorStop(1, "#ffffff");
          ctx.fillStyle = enamel;
          ctx.beginPath();
          ctx.arc(0, 0, radius, 0, TAU);
          ctx.fill();
          ctx.restore();
        }
      } else {
        ctx.save();
        placeAt(centerWorld);
        const size =
          face.inset *
          (label.length > 1 ? (kite ? 1.24 : 1.35) : kite ? 1.46 : 1.54) *
          (0.75 + 0.25 * alpha);
        if (points.length === 3 && !twist) ctx.translate(0, face.inset * 0.07);
        ctx.scale(size / 100, size / 100);
        ctx.font = "700 100px system-ui, sans-serif";
        ctx.textAlign = "center";
        ctx.fillStyle = isWin ? "#ffffff" : "#e5e7eb";
        if (isWin && focusStrength > 0.2) {
          ctx.shadowColor = `rgba(0,0,0,${0.42 * focusStrength})`;
          ctx.shadowBlur = 4;
          ctx.shadowOffsetY = 1.5;
        }
        const metrics = measureDieLabel(ctx, label);
        const textX = metrics.textX;
        const textY = metrics.textY;
        ctx.fillText(label, textX, textY, 132);
        // 10 面及以上骰子给 6 / 9 加底杠，随面切线一起透视旋转，避免混淆
        if (sides >= 10 && (label === "6" || label === "9")) {
          const underlineY = textY + metrics.descent + 6;
          ctx.fillRect(-17, underlineY, 34, 7);
        }
        ctx.restore();
      }
    }
    ctx.restore();
  }
  ctx.restore();
}

const dieLabelMetricsCache = new Map<string, { textX: number; textY: number; descent: number }>();

function measureDieLabel(ctx: CanvasRenderingContext2D, label: string) {
  let cached = dieLabelMetricsCache.get(label);
  if (!cached) {
    const metrics = ctx.measureText(label);
    cached = {
      textX: (metrics.actualBoundingBoxLeft - metrics.actualBoundingBoxRight) / 2,
      textY: (metrics.actualBoundingBoxAscent - metrics.actualBoundingBoxDescent) / 2,
      descent: metrics.actualBoundingBoxDescent,
    };
    dieLabelMetricsCache.set(label, cached);
  }
  return cached;
}

function silhouette(points: [number, number][]): [number, number][] {
  const sorted = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const chain = (list: [number, number][]) => {
    const result: [number, number][] = [];
    for (const p of list) {
      while (result.length >= 2) {
        const a = result.at(-2)!;
        const b = result.at(-1)!;
        if ((b[0] - a[0]) * (p[1] - a[1]) > (b[1] - a[1]) * (p[0] - a[0])) break;
        result.pop();
      }
      result.push(p);
    }
    result.pop();
    return result;
  };
  const lower = chain(sorted);
  sorted.reverse();
  return lower.concat(chain(sorted));
}

const pips: Record<number, [number, number][]> = {
  1: [[0, 0]],
  2: [
    [-1, -1],
    [1, 1],
  ],
  3: [
    [-1, -1],
    [0, 0],
    [1, 1],
  ],
  4: [
    [-1, -1],
    [1, -1],
    [-1, 1],
    [1, 1],
  ],
  5: [
    [-1, -1],
    [1, -1],
    [0, 0],
    [-1, 1],
    [1, 1],
  ],
  6: [
    [-1, -1],
    [1, -1],
    [-1, 0],
    [1, 0],
    [-1, 1],
    [1, 1],
  ],
};
