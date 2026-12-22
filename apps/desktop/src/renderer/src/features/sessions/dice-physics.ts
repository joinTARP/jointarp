export const TAU = Math.PI * 2;
export type Vec3 = [number, number, number];
export type Quat = [number, number, number, number];

export interface Face {
  points: Vec3[];
  center: Vec3;
  right: Vec3;
  up: Vec3;
  normal: Vec3;
  inset: number;
}

export interface DieSpec {
  sides: number;
  digit?: "tens" | "units";
  value?: number;
}

/** 相机俯视倾角（相对正顶视前倾 14.9°，即 75.1° 俯角，小于 d20 半外二面角 20.9°）与视距。 */
export const CAMERA_PITCH = 0.26;
export const CAMERA_DIST = 14.5;
const SIN_PITCH = Math.sin(CAMERA_PITCH);
const COS_PITCH = Math.cos(CAMERA_PITCH);
export const CAMERA_DIR: Vec3 = [0, COS_PITCH, SIN_PITCH];
export const CAMERA_UP: Vec3 = [0, SIN_PITCH, -COS_PITCH];

export interface TrayBounds {
  width: number;
  height: number;
  unitPx: number;
  halfX: number;
  halfZ: number;
}

export interface DieFrame {
  pos: Vec3;
  quat: Quat;
  visible: boolean;
}

export interface ImpactEvent {
  time: number;
  x: number;
  z: number;
  strength: number;
  kind: "floor" | "wall" | "die";
}

export interface SimulatedDie {
  frames: DieFrame[];
  labels: string[];
  winFaceIndex: number;
  /** 将获胜面刻字旋正的平面旋转角（弧度），全程固定在面上避免落定倒立。 */
  faceUpTwist: number;
  finalPos: Vec3;
  finalQuat: Quat;
}

export interface ThrowSimulation {
  fps: number;
  duration: number;
  dice: SimulatedDie[];
  impacts: ImpactEvent[];
  entrySide: 1 | -1;
  releaseTime: number;
  releaseOrigin: Vec3;
}

// ---------- 向量与四元数工具 ----------

export function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value));
}
export function add(a: Vec3, b: Vec3): Vec3 {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}
export function sub(a: Vec3, b: Vec3): Vec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}
export function scale(a: Vec3, value: number): Vec3 {
  return [a[0] * value, a[1] * value, a[2] * value];
}
export function dot(a: Vec3, b: Vec3) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}
export function cross(a: Vec3, b: Vec3): Vec3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}
export function length(a: Vec3) {
  return Math.hypot(a[0], a[1], a[2]);
}
export function normalize(a: Vec3): Vec3 {
  const value = length(a) || 1;
  return scale(a, 1 / value);
}

export function rotateVecByQuat(v: Vec3, q: Quat): Vec3 {
  const [qx, qy, qz, qw] = q;
  const [vx, vy, vz] = v;
  const tx = 2 * (qy * vz - qz * vy);
  const ty = 2 * (qz * vx - qx * vz);
  const tz = 2 * (qx * vy - qy * vx);
  return [
    vx + qw * tx + (qy * tz - qz * ty),
    vy + qw * ty + (qz * tx - qx * tz),
    vz + qw * tz + (qx * ty - qy * tx),
  ];
}

export function quatMultiply(a: Quat, b: Quat): Quat {
  const [ax, ay, az, aw] = a;
  const [bx, by, bz, bw] = b;
  return [
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
  ];
}

export function quatFromAxisAngle(axis: Vec3, angle: number): Quat {
  const [x, y, z] = normalize(axis);
  const half = angle / 2;
  const s = Math.sin(half);
  return [x * s, y * s, z * s, Math.cos(half)];
}

export function quatFromTo(from: Vec3, to: Vec3): Quat {
  const a = normalize(from);
  const b = normalize(to);
  const d = dot(a, b);
  if (d > 0.999999) return [0, 0, 0, 1];
  if (d < -0.999999) {
    const ortho = Math.abs(a[0]) < 0.9 ? cross(a, [1, 0, 0]) : cross(a, [0, 1, 0]);
    return quatFromAxisAngle(ortho, Math.PI);
  }
  const c = cross(a, b);
  const q: Quat = [c[0], c[1], c[2], 1 + d];
  const len = Math.hypot(q[0], q[1], q[2], q[3]) || 1;
  return [q[0] / len, q[1] / len, q[2] / len, q[3] / len];
}

export function quatSlerp(a: Quat, b: Quat, t: number): Quat {
  let [bx, by, bz, bw] = b;
  let cosHalf = a[0] * bx + a[1] * by + a[2] * bz + a[3] * bw;
  if (cosHalf < 0) {
    cosHalf = -cosHalf;
    bx = -bx;
    by = -by;
    bz = -bz;
    bw = -bw;
  }
  if (cosHalf > 0.9995) {
    const rx = a[0] + (bx - a[0]) * t;
    const ry = a[1] + (by - a[1]) * t;
    const rz = a[2] + (bz - a[2]) * t;
    const rw = a[3] + (bw - a[3]) * t;
    const len = Math.hypot(rx, ry, rz, rw) || 1;
    return [rx / len, ry / len, rz / len, rw / len];
  }
  const halfTheta = Math.acos(clamp(cosHalf, -1, 1));
  const sinHalf = Math.sin(halfTheta);
  const ratioA = Math.sin((1 - t) * halfTheta) / sinHalf;
  const ratioB = Math.sin(t * halfTheta) / sinHalf;
  return [
    a[0] * ratioA + bx * ratioB,
    a[1] * ratioA + by * ratioB,
    a[2] * ratioA + bz * ratioB,
    a[3] * ratioA + bw * ratioB,
  ];
}

// ---------- 相机投影 ----------

export function worldToCamera(p: Vec3): Vec3 {
  const [px, py, pz] = p;
  return [px, py * SIN_PITCH - pz * COS_PITCH, py * COS_PITCH + pz * SIN_PITCH];
}

export function projectCamera(cam: Vec3, unitPx: number): { x: number; y: number; scale: number } {
  const denom = Math.max(2.2, CAMERA_DIST - cam[2]);
  const persp = CAMERA_DIST / denom;
  return {
    x: cam[0] * persp * unitPx,
    y: -cam[1] * persp * unitPx,
    scale: persp,
  };
}

export function projectWorld(p: Vec3, unitPx: number) {
  return projectCamera(worldToCamera(p), unitPx);
}

/** 由托盘 DOM 像素尺寸和骰子数量计算物理缩放比例和托盘内部围墙边界。 */
export function trayBoundsFor(width: number, height: number, count: number): TrayBounds {
  const safeW = Math.max(120, width);
  const safeH = Math.max(72, height);
  // 骰子数量越多适度缩小单颗尺寸，保证盘内留足滚动与停稳空间。
  const baseByHeight = safeH * (count <= 2 ? 0.255 : count <= 4 ? 0.225 : 0.19);
  const baseByWidth = safeW / Math.max(7.2, 2.35 * Math.min(count, 6) + 2.4);
  const unitPx = clamp(Math.min(baseByHeight, baseByWidth), 16, 36);
  // 由像素边界反推桌面 y=0 处的可视半宽与半深，再扣除 0.9 半径边距防止贴边裁切。
  const halfX = Math.max(2.4, (safeW * 0.48) / unitPx - 0.55);
  const halfZ = Math.max(1.35, (safeH * 0.48) / (unitPx * COS_PITCH) - 0.55);
  return { width: safeW, height: safeH, unitPx, halfX, halfZ };
}

// ---------- 标准多面体几何与物理碰撞体 ----------

const rawMeshes = new Map<number, Face[]>();

export function supportedShape(sides: number) {
  return [4, 6, 8, 10, 12, 20].includes(sides) ? sides : 6;
}

function verticesFor(sides: number): Vec3[] {
  if (sides === 4)
    return [
      [1, 1, 1],
      [1, -1, -1],
      [-1, 1, -1],
      [-1, -1, 1],
    ];
  if (sides === 8)
    return [
      [1, 0, 0],
      [-1, 0, 0],
      [0, 1, 0],
      [0, -1, 0],
      [0, 0, 1],
      [0, 0, -1],
    ];
  if (sides === 10) {
    // 交错双环的高度由风筝面四顶点共面确定。
    const pole = 1.045;
    const h = pole * Math.tan(Math.PI / 10) ** 2;
    const vertices: Vec3[] = [
      [0, pole, 0],
      [0, -pole, 0],
    ];
    for (let i = 0; i < 10; i++) {
      const angle = (i * TAU) / 10;
      vertices.push([Math.cos(angle), i % 2 ? -h : h, Math.sin(angle)]);
    }
    return vertices;
  }
  const phi = (1 + Math.sqrt(5)) / 2;
  const vertices: Vec3[] = [];
  for (const x of [-1, 1])
    for (const y of [-1, 1]) {
      if (sides !== 20) vertices.push([x, y, 1], [x, y, -1]);
      if (sides === 6) continue;
      const a = sides === 12 ? x / phi : x;
      const b = y * phi;
      vertices.push([0, a, b], [a, b, 0], [b, 0, a]);
    }
  return vertices;
}

/** 返回外接球半径 = 1 的标准多面体（质心在原点，对面按逆序配对）。 */
export function rawMeshFor(sides: number): Face[] {
  const shape = supportedShape(sides);
  const cached = rawMeshes.get(shape);
  if (cached) return cached;
  const vertices = verticesFor(shape);
  const radius = Math.max(...vertices.map(length));
  const points = vertices.map((v) => scale(v, 1 / radius));
  const faces: Face[] = [];
  for (let a = 0; a < points.length - 2; a++)
    for (let b = a + 1; b < points.length - 1; b++)
      for (let c = b + 1; c < points.length; c++) {
        const origin = points[a]!;
        let normal = normalize(cross(sub(points[b]!, origin), sub(points[c]!, origin)));
        if (dot(normal, origin) < 0) normal = scale(normal, -1);
        const distance = dot(normal, origin);
        if (
          distance < 0.001 ||
          points.some((p) => dot(normal, p) > distance + 0.001) ||
          faces.some((f) => dot(normal, f.normal) > 0.9999)
        )
          continue;
        const ring = points.filter((p) => Math.abs(dot(normal, p) - distance) < 0.001);
        let center = scale(ring.reduce(add), 1 / ring.length);
        let up = normalize(sub(origin, center));
        let right = cross(up, normal);
        const angle = (p: Vec3) => Math.atan2(dot(sub(p, center), right), dot(sub(p, center), up));
        ring.sort((a, b) => angle(a) - angle(b));
        if (shape === 10) {
          const waist = ring[(ring.indexOf(origin) + 2) % 4]!;
          center = scale(add(ring.reduce(add), add(origin, waist)), 1 / 6);
        }
        if (shape === 6) {
          right = normalize(sub(ring[1]!, ring[0]!));
          up = cross(normal, right);
        }
        const inset = Math.min(
          ...ring.map((p, i) => {
            const edge = normalize(sub(ring[(i + 1) % ring.length]!, p));
            return length(cross(edge, sub(center, p)));
          }),
        );
        faces.push({ points: ring, normal, center, up, right, inset });
      }
  if (shape !== 4) {
    for (let i = 0; i < faces.length / 2; i++) {
      const opposite = faces.findIndex((face) => dot(face.normal, faces[i]!.normal) < -0.9999);
      const end = faces.length - i - 1;
      [faces[opposite], faces[end]] = [faces[end]!, faces[opposite]!];
    }
  }
  rawMeshes.set(shape, faces);
  return faces;
}

/** 任意面平贴桌面时的质心高度（内切半径）。 */
export function supportHeightFor(sides: number): number {
  const face = rawMeshFor(sides)[0]!;
  return Math.abs(dot(face.center, face.normal));
}

/** 计算使指定面朝上（d4 则朝向相机并让底面贴地）的标准静态四元数。 */
export function restQuatFor(sides: number, faceIndex = 0, yaw = 0): Quat {
  const faces = rawMeshFor(sides);
  const face = faces[faceIndex] ?? faces[0]!;
  if (supportedShape(sides) === 4) {
    // d4 底面贴桌面 (0, -1, 0)，将结果侧面直接转向 +Z 相机方向，不再做顶面偏航覆盖。
    const bottomIndex = (faceIndex + 1) % faces.length;
    const bottom = faces[bottomIndex]!;
    const toFloor = quatFromTo(bottom.normal, [0, -1, 0]);
    const sideNormal = rotateVecByQuat(face.normal, toFloor);
    const flatAngle = Math.atan2(sideNormal[0], sideNormal[2]);
    const base = quatMultiply(quatFromAxisAngle([0, 1, 0], -flatAngle), toFloor);
    return quatMultiply(quatFromAxisAngle([0, 1, 0], yaw), base);
  }
  const base = quatFromTo(face.normal, [0, 1, 0]);
  const upright = computeFaceUprightYaw(face, base);
  return quatMultiply(quatFromAxisAngle([0, 1, 0], upright + yaw), base);
}

function computeFaceUprightYaw(face: Face, quat: Quat): number {
  const upWorld = rotateVecByQuat(face.up, quat);
  // 投影到桌面 XZ 平面，让 up 指向 -Z（屏幕上方）。
  const len = Math.hypot(upWorld[0], upWorld[2]);
  if (len < 1e-4) return 0;
  return Math.atan2(upWorld[0], -upWorld[2]);
}

/** 计算绕获胜面法线的旋转角，使刻字在落定姿态下正立朝向屏幕上方。 */
export function uprightTwistForFace(face: Face, quat: Quat): number {
  const upWorld = rotateVecByQuat(face.up, quat);
  const rightWorld = rotateVecByQuat(face.right, quat);
  const upCam = worldToCamera(upWorld);
  const rightCam = worldToCamera(rightWorld);
  // 我们希望旋转后的 up' = cos(θ)*up + sin(θ)*right 在相机平面投影尽量指向 (0, +1)。
  // 即最大化 cos(θ)*upCam.y + sin(θ)*rightCam.y。
  return Math.atan2(rightCam[1], upCam[1]);
}

/** 构造所有面标签并把目标点数映射交换到 winFaceIndex（保持对面之和守恒）。 */
export function mapFaceLabels(
  sides: number,
  value: number | undefined,
  digit: "tens" | "units" | undefined,
  winFaceIndex: number,
  faceCount: number,
): string[] {
  const result =
    digit === "tens"
      ? Math.floor(((value ?? 0) % 100) / 10)
      : digit === "units"
        ? (value ?? 0) % 10
        : (value ?? sides) - 1;
  const numbers = Array.from({ length: faceCount }, (_, i) => i % sides);
  if (sides === faceCount && result >= 0 && result < sides) {
    const opposite = (index: number) => sides - 1 - index;
    [numbers[winFaceIndex], numbers[result]] = [result, winFaceIndex];
    if (opposite(winFaceIndex) !== result) {
      numbers[opposite(winFaceIndex)] = opposite(result);
      numbers[opposite(result)] = opposite(winFaceIndex);
    }
  } else {
    numbers[winFaceIndex] = result;
  }
  return numbers.map((number) =>
    digit === "tens" ? `${number}0` : String(digit ? number : number + 1),
  );
}

/** 采样模拟序列中时间 t（秒）对应的插值位姿。 */
export function sampleDieFrame(
  frames: readonly DieFrame[],
  fps: number,
  timeSec: number,
): DieFrame {
  if (!frames.length) return { pos: [0, 0, 0], quat: [0, 0, 0, 1], visible: true };
  const exact = clamp(timeSec * fps, 0, frames.length - 1);
  const lo = Math.floor(exact);
  const hi = Math.min(frames.length - 1, lo + 1);
  const f0 = frames[lo]!;
  const f1 = frames[hi]!;
  if (lo === hi || !f0.visible || !f1.visible) return f1.visible ? f1 : f0;
  const frac = exact - lo;
  return {
    pos: [
      f0.pos[0] + (f1.pos[0] - f0.pos[0]) * frac,
      f0.pos[1] + (f1.pos[1] - f0.pos[1]) * frac,
      f0.pos[2] + (f1.pos[2] - f0.pos[2]) * frac,
    ],
    quat: quatSlerp(f0.quat, f1.quat, frac),
    visible: true,
  };
}

// ---------- 轻量程序化 Web Audio 掷骰碰撞音效 ----------

let audioCtx: AudioContext | null = null;
let noiseBuffer: AudioBuffer | null = null;

function getAudio(): { ctx: AudioContext; noise: AudioBuffer } | null {
  if (typeof window === "undefined") return null;
  const Ctor = window.AudioContext;
  if (!Ctor) return null;
  try {
    if (!audioCtx) audioCtx = new Ctor();
    if (audioCtx.state === "suspended") void audioCtx.resume().catch(() => {});
    if (audioCtx.state !== "running") return null;
    if (!noiseBuffer) {
      const length = Math.floor(audioCtx.sampleRate * 0.06);
      noiseBuffer = audioCtx.createBuffer(1, length, audioCtx.sampleRate);
      const data = noiseBuffer.getChannelData(0);
      for (let i = 0; i < length; i++) data[i] = Math.random() * 2 - 1;
    }
    return { ctx: audioCtx, noise: noiseBuffer };
  } catch {
    return null;
  }
}

/** 提前解锁音频上下文（应在用户点击掷骰按钮或骰盘时调用）。 */
export function primeDiceAudio() {
  if (typeof window === "undefined" || !window.AudioContext) return;
  try {
    if (!audioCtx) audioCtx = new window.AudioContext();
    if (audioCtx.state === "suspended") void audioCtx.resume().catch(() => {});
  } catch {
    // 忽略受限环境音频初始化失败
  }
}

/** 根据碰撞类型和冲量合成清脆的桌面/托盘/骰子碰撞声。 */
export function playDiceImpact(kind: ImpactEvent["kind"], strength: number) {
  const audio = getAudio();
  if (!audio) return;
  const { ctx, noise } = audio;
  const now = ctx.currentTime;
  const gainLevel = clamp(strength, 0.1, 1) * (kind === "die" ? 0.18 : 0.22);

  // 短促滤波噪声（硬质接触瞬态）
  const src = ctx.createBufferSource();
  src.buffer = noise;
  const filter = ctx.createBiquadFilter();
  filter.type = "bandpass";
  filter.frequency.setValueAtTime(kind === "die" ? 2900 : kind === "wall" ? 1650 : 1050, now);
  filter.Q.setValueAtTime(kind === "die" ? 3.2 : 1.8, now);

  const noiseGain = ctx.createGain();
  noiseGain.gain.setValueAtTime(gainLevel, now);
  noiseGain.gain.exponentialRampToValueAtTime(0.001, now + (kind === "die" ? 0.028 : 0.045));

  src.connect(filter);
  filter.connect(noiseGain);
  noiseGain.connect(ctx.destination);
  src.start(now);
  src.stop(now + 0.055);

  // 桌板/骰体低频短共振（提供“实心砸落”的重量感）
  const osc = ctx.createOscillator();
  osc.type = "triangle";
  const baseFreq = kind === "die" ? 680 : kind === "wall" ? 290 : 175;
  osc.frequency.setValueAtTime(baseFreq * (0.92 + Math.random() * 0.16), now);
  osc.frequency.exponentialRampToValueAtTime(baseFreq * 0.55, now + 0.04);

  const oscGain = ctx.createGain();
  oscGain.gain.setValueAtTime(gainLevel * (kind === "floor" ? 0.75 : 0.45), now);
  oscGain.gain.exponentialRampToValueAtTime(0.001, now + 0.048);

  osc.connect(oscGain);
  oscGain.connect(ctx.destination);
  osc.start(now);
  osc.stop(now + 0.055);
}
