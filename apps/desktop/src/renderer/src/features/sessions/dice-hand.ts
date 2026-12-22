import { clamp } from "./dice-physics";

export interface HandPoseState {
  /** 掌心/释放锚点在视口（或画布）中的屏幕坐标 */
  x: number;
  y: number;
  /** 手部基准像素尺度（一般与骰子 unitPx 成比例） */
  scale: number;
  /** 1 表示从右侧伸向左方抛掷，-1 表示从左侧伸向右方抛掷 */
  entrySide: 1 | -1;
  /** 手腕整体旋转角（弧度，正向向下摆动） */
  rotation: number;
  /** 0 = 拢掌蓄力握骰，1 = 五指舒张甩出 */
  open: number;
  /** 整体不透明度 0..1 */
  opacity: number;
  /** 甩手瞬间速度弧线强度 0..1 */
  flickIntensity: number;
}

type Pt = [number, number];

// 极简剪影手的两组等拓扑控制点轮廓（局部坐标系：掌心释放点为 (0, 0)，手腕朝向 +X，拇指在 -Y 上方）
// 路径顺序：手腕上缘 -> 拇指外侧 -> 拇指尖 -> 虎口 -> 食指 -> 中指 -> 无名指 -> 小指 -> 掌底 -> 手腕下缘
const CUPPED_CONTOUR: Pt[] = [
  [3.65, -0.82], // 0 手腕上缘
  [2.25, -0.96], // 1 掌背上缘
  [1.25, -1.22], // 2 拇指根外侧
  [0.35, -1.24], // 3 拇指中节
  [-0.36, -0.92], // 4 拇指尖
  [0.24, -0.58], // 5 虎口内收
  [-0.68, -0.74], // 6 食指中段
  [-1.24, -0.46], // 7 食指尖（微拢）
  [-0.58, -0.18], // 8 食中指缝
  [-1.34, -0.02], // 9 中指尖（微拢）
  [-0.62, 0.24], // 10 中无名指缝
  [-1.18, 0.44], // 11 无名指尖
  [-0.48, 0.62], // 12 无小指缝
  [-0.88, 0.82], // 13 小指尖
  [0.18, 1.06], // 14 小指外侧掌缘
  [1.45, 1.02], // 15 掌跟下缘
  [2.55, 0.78], // 16 腕底过渡
  [3.65, 0.72], // 17 手腕下缘
];

const OPEN_CONTOUR: Pt[] = [
  [3.75, -0.78], // 0 手腕上缘
  [2.28, -0.94], // 1 掌背上缘
  [1.18, -1.36], // 2 拇指根外侧（外展）
  [0.22, -1.68], // 3 拇指中节（张开）
  [-0.58, -1.52], // 4 拇指尖
  [0.26, -0.74], // 5 虎口
  [-0.95, -1.04], // 6 食指中段
  [-1.92, -0.96], // 7 食指尖（舒展前指）
  [-0.78, -0.34], // 8 食中指缝
  [-2.14, -0.22], // 9 中指尖（最修长）
  [-0.76, 0.18], // 10 中无名指缝
  [-1.92, 0.44], // 11 无名指尖
  [-0.64, 0.64], // 12 无小指缝
  [-1.44, 0.96], // 13 小指尖（微翘）
  [0.14, 1.12], // 14 小指外侧掌缘
  [1.48, 1.04], // 15 掌跟下缘
  [2.58, 0.76], // 16 腕底过渡
  [3.75, 0.68], // 17 手腕下缘
];

function lerp(a: number, b: number, t: number) {
  return a + (b - a) * t;
}

function easeOutCubic(t: number) {
  const u = 1 - clamp(t, 0, 1);
  return 1 - u * u * u;
}

function easeInOutQuad(t: number) {
  const x = clamp(t, 0, 1);
  return x < 0.5 ? 2 * x * x : 1 - (-2 * x + 2) ** 2 / 2;
}

/** 根据投掷经过时间计算极简剪影手的位姿（与骰子出手时刻 releaseTime 精准对齐）。 */
export function computeThrowHandPose(params: {
  elapsedSec: number;
  releaseTimeSec: number;
  releaseScreenX: number;
  releaseScreenY: number;
  unitPx: number;
  entrySide: 1 | -1;
}): HandPoseState | null {
  const { elapsedSec, releaseTimeSec, releaseScreenX, releaseScreenY, unitPx, entrySide } = params;
  const totalVisible = releaseTimeSec + 0.38;
  if (elapsedSec > totalVisible) return null;

  const scale = clamp(unitPx * 1.18, 28, 46);
  const dir = entrySide; // +1 从右侧向左甩，-1 从左侧向右甩

  if (elapsedSec < releaseTimeSec) {
    // 阶段 1：从卡片外侧蓄力前送，手腕准备发力
    const p = releaseTimeSec > 0 ? clamp(elapsedSec / releaseTimeSec, 0, 1) : 1;
    const thrust = easeInOutQuad(p);
    // 稍微先从更外侧拉入，再猛地推进到释放锚点
    const pullBack = Math.sin(p * Math.PI) * 0.25;
    const offsetX = dir * scale * ((1 - thrust) * 2.1 + pullBack);
    const offsetY = -scale * (0.45 * (1 - thrust) + pullBack * 0.25);
    return {
      x: releaseScreenX + offsetX,
      y: releaseScreenY + offsetY,
      scale,
      entrySide,
      rotation: dir * lerp(0.28, -0.06, thrust),
      open: lerp(0, 0.16, p * p),
      opacity: easeOutCubic(clamp(p * 1.8, 0, 1)),
      flickIntensity: 0,
    };
  }

  // 阶段 2：指尖猛然张开甩出骰子，随后顺着余势微微回收并丝滑淡出
  const after = elapsedSec - releaseTimeSec;
  const openT = easeOutCubic(clamp(after / 0.12, 0, 1));
  const followThrough = easeOutCubic(clamp(after / 0.16, 0, 1));
  const retract = easeInOutQuad(clamp((after - 0.14) / 0.24, 0, 1));
  const fadeOut = 1 - easeInOutQuad(clamp((after - 0.11) / 0.26, 0, 1));
  const flick = after < 0.22 ? Math.sin((after / 0.22) * Math.PI) : 0;

  // 释放瞬间顺势前送一点点，再向来路收回退场
  const forwardX = -dir * scale * 0.55 * followThrough;
  const retractX = dir * scale * 1.85 * retract;
  const followY = scale * 0.26 * followThrough - scale * 0.35 * retract;

  return {
    x: releaseScreenX + forwardX + retractX,
    y: releaseScreenY + followY,
    scale,
    entrySide,
    rotation: dir * lerp(-0.06, -0.34, followThrough) + dir * 0.22 * retract,
    open: lerp(0.16, 1, openT),
    opacity: fadeOut,
    flickIntensity: flick,
  };
}

/** 在摇骰等待期间绘制托盘外侧轻摇蓄力的极简剪影手。 */
export function computeShakeHandPose(params: {
  elapsedSec: number;
  trayRect: DOMRect;
  unitPx: number;
  entrySide: 1 | -1;
}): HandPoseState {
  const { elapsedSec, trayRect, unitPx, entrySide } = params;
  const scale = clamp(unitPx * 1.08, 26, 42);
  const appear = easeOutCubic(clamp(elapsedSec / 0.18, 0, 1));
  // 随手影完全浮现后平滑起振，避免刚点击那一帧突跳
  const swayEnv = appear * appear;
  const osc = Math.sin(elapsedSec * 15) * swayEnv;
  const osc2 = Math.sin(elapsedSec * 20) * swayEnv;
  const anchorX = entrySide > 0 ? trayRect.right + scale * 0.55 : trayRect.left - scale * 0.55;
  const anchorY = trayRect.top + trayRect.height * 0.42;

  return {
    x: anchorX + entrySide * scale * (1 - appear) * 1.5 + osc * 3.5,
    y: anchorY + osc2 * 4.2,
    scale,
    entrySide,
    rotation: entrySide * (0.14 + osc * 0.1),
    open: 0.04 + Math.abs(osc) * 0.05,
    opacity: appear * 0.85,
    flickIntensity: 0,
  };
}

/** 用平滑闭合二次贝塞尔路径绘制极简剪影手（支持自动适配深浅主题与手腕渐隐）。 */
export function drawSilhouetteHand(
  ctx: CanvasRenderingContext2D,
  pose: HandPoseState,
  dark: boolean,
) {
  if (pose.opacity <= 0.01) return;

  const points: Pt[] = CUPPED_CONTOUR.map((c, idx) => {
    const o = OPEN_CONTOUR[idx]!;
    return [lerp(c[0], o[0], pose.open), lerp(c[1], o[1], pose.open)];
  });

  const traceSmoothContour = () => {
    const n = points.length;
    const last = points[n - 1]!;
    const first = points[0]!;
    ctx.beginPath();
    ctx.moveTo((last[0] + first[0]) / 2, (last[1] + first[1]) / 2);
    for (let i = 0; i < n; i++) {
      const curr = points[i]!;
      const next = points[(i + 1) % n]!;
      ctx.quadraticCurveTo(curr[0], curr[1], (curr[0] + next[0]) / 2, (curr[1] + next[1]) / 2);
    }
    ctx.closePath();
  };

  ctx.save();
  ctx.translate(pose.x, pose.y);
  ctx.rotate(pose.rotation);
  ctx.scale(pose.entrySide * pose.scale, pose.scale);

  // 1. 柔和投影层，表现手悬在卡片上方的空间层次
  ctx.save();
  ctx.translate(0.14, 0.36);
  traceSmoothContour();
  const shadowGrad = ctx.createLinearGradient(-2.2, 0, 3.65, 0);
  const shadowAlpha = (dark ? 0.34 : 0.15) * pose.opacity;
  shadowGrad.addColorStop(0, `rgba(0,0,0,${shadowAlpha})`);
  shadowGrad.addColorStop(0.68, `rgba(0,0,0,${shadowAlpha * 0.6})`);
  shadowGrad.addColorStop(1, "rgba(0,0,0,0)");
  ctx.fillStyle = shadowGrad;
  ctx.fill();
  ctx.restore();

  // 2. 极简半透明剪影主体（手腕末端自然渐隐，不生硬截断）
  traceSmoothContour();
  const bodyGrad = ctx.createLinearGradient(-2.2, -0.4, 3.7, 0.2);
  if (dark) {
    bodyGrad.addColorStop(0, `rgba(226, 232, 240, ${0.26 * pose.opacity})`);
    bodyGrad.addColorStop(0.55, `rgba(203, 213, 225, ${0.18 * pose.opacity})`);
    bodyGrad.addColorStop(0.84, `rgba(148, 163, 184, ${0.07 * pose.opacity})`);
    bodyGrad.addColorStop(1, "rgba(148, 163, 184, 0)");
  } else {
    bodyGrad.addColorStop(0, `rgba(30, 36, 46, ${0.24 * pose.opacity})`);
    bodyGrad.addColorStop(0.55, `rgba(51, 60, 74, ${0.16 * pose.opacity})`);
    bodyGrad.addColorStop(0.84, `rgba(71, 85, 105, ${0.06 * pose.opacity})`);
    bodyGrad.addColorStop(1, "rgba(71, 85, 105, 0)");
  }
  ctx.fillStyle = bodyGrad;
  ctx.fill();

  // 3. 纤细轮廓高光线，勾勒优雅手势边缘
  const rimGrad = ctx.createLinearGradient(-2.2, -0.8, 3.4, 0.3);
  if (dark) {
    rimGrad.addColorStop(0, `rgba(248, 250, 252, ${0.42 * pose.opacity})`);
    rimGrad.addColorStop(0.65, `rgba(226, 232, 240, ${0.18 * pose.opacity})`);
    rimGrad.addColorStop(1, "rgba(226, 232, 240, 0)");
  } else {
    rimGrad.addColorStop(0, `rgba(15, 23, 42, ${0.34 * pose.opacity})`);
    rimGrad.addColorStop(0.65, `rgba(30, 41, 59, ${0.14 * pose.opacity})`);
    rimGrad.addColorStop(1, "rgba(30, 41, 59, 0)");
  }
  ctx.strokeStyle = rimGrad;
  ctx.lineWidth = 1.25 / pose.scale;
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  ctx.stroke();

  // 4. 极轻的掌心折痕与指节暗示线，增加立体层次而不显杂乱
  ctx.beginPath();
  ctx.moveTo(lerp(0.65, 0.55, pose.open), lerp(-0.52, -0.62, pose.open));
  ctx.quadraticCurveTo(
    lerp(0.28, 0.24, pose.open),
    lerp(0.08, 0.04, pose.open),
    lerp(0.58, 0.52, pose.open),
    lerp(0.68, 0.72, pose.open),
  );
  ctx.strokeStyle = dark
    ? `rgba(248, 250, 252, ${0.16 * pose.opacity})`
    : `rgba(15, 23, 42, ${0.14 * pose.opacity})`;
  ctx.lineWidth = 1 / pose.scale;
  ctx.stroke();

  // 5. 甩手瞬间指尖微弧速度线，增强抛射劲道
  if (pose.flickIntensity > 0.04) {
    const arcAlpha = pose.flickIntensity * pose.opacity * (dark ? 0.34 : 0.24);
    ctx.strokeStyle = dark ? `rgba(248,250,252,${arcAlpha})` : `rgba(30,41,59,${arcAlpha})`;
    ctx.lineWidth = 1.15 / pose.scale;
    for (const [r, startA, endA] of [
      [2.35, Math.PI * 0.84, Math.PI * 1.12],
      [2.72, Math.PI * 0.91, Math.PI * 1.08],
    ] as const) {
      ctx.beginPath();
      ctx.arc(0.35, 0.05, r, startA, endA);
      ctx.stroke();
    }
  }

  ctx.restore();
}

export const HAND_RELEASE_DELAY_SEC = 0.095;
