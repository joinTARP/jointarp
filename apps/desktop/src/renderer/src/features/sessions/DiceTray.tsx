import { cn } from "cn";
import { memo, useEffect, useRef } from "react";

/** waiting：待掷浮动，shaking：摇晃，throwing：翻滚弹跳，settled：展示结果。 */
export type DiceTrayPhase = "waiting" | "shaking" | "throwing" | "settled";

const THROW_MS = 1_020;
const TAU = Math.PI * 2;
type Vec3 = [number, number, number];
interface Face {
  points: Vec3[];
  center: Vec3;
  right: Vec3;
  up: Vec3;
  normal: Vec3;
  inset: number;
}
interface DieSpec {
  sides: number;
  digit?: "tens" | "units";
  value?: number;
}
export const DiceTray = memo(function DiceTray({
  sides,
  count,
  values,
  phase,
  onSettled,
  className,
}: {
  sides: number;
  count: number;
  values?: readonly number[];
  phase: DiceTrayPhase;
  onSettled?: () => void;
  className?: string;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const held = useRef<HeldDie[]>([]);
  const callbackRef = useRef(onSettled);
  callbackRef.current = onSettled;
  const valueKey = values?.join(",") ?? "";

  useEffect(() => {
    const canvas = canvasRef.current;
    const context = canvas?.getContext("2d");
    if (!canvas || !context) return;
    const specs = createSpecs(sides, count, values);
    const dice = specs.map((spec, index) => dieFor(spec, index, phase));
    const rolls =
      phase === "throwing"
        ? dice.map((die, i) => releaseFor(i, sides, die.faces[0]!, held.current[i]))
        : [];
    if (phase === "throwing") held.current = [];
    const preference = window.matchMedia("(prefers-reduced-motion: reduce)");
    const started = performance.now();
    let frame = 0;
    let settledSent = false;
    let dark = false;
    let width = 0;
    let height = 0;
    let layout: ReturnType<typeof layoutDice> = [];

    const render = (now: number) => {
      const elapsed = Math.max(0, now - started);
      const reduced = preference.matches;
      context.clearRect(0, 0, width, height);
      let moving = false;
      layout.forEach(({ x, y, radius, travel }, index) => {
        const roll = !reduced && rolls[index];
        const local = roll ? Math.min(elapsed / roll.duration, 1) : 1;
        moving ||= local < 1;
        const pose =
          roll && local < 1
            ? throwPose(roll, local, travel)
            : idlePose(reduced ? "settled" : phase, elapsed, index, sides);
        const die = dice[index]!;
        if (phase === "waiting" || phase === "shaking")
          held.current[index] = { pose, face: die.faces[0]! };
        context.save();
        context.translate(x + pose.dx * radius, y);
        context.scale(radius, radius);
        drawDie(context, die.faces, die.labels, specs[index]!, pose, dark);
        context.restore();
      });
      if (phase === "throwing" && !moving && !settledSent) {
        settledSent = true;
        callbackRef.current?.();
      }
      if (
        !reduced &&
        (phase === "waiting" || phase === "shaking" || (phase === "throwing" && moving))
      )
        frame = requestAnimationFrame(render);
    };

    const refresh = () => {
      cancelAnimationFrame(frame);
      width = canvas.clientWidth;
      height = canvas.clientHeight;
      dark = document.documentElement.classList.contains("dark");
      const dpr = Math.min(window.devicePixelRatio || 1, 3);
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      context.setTransform(dpr, 0, 0, dpr, 0, 0);
      layout = layoutDice(width, height, specs.length, sides === 100);
      render(performance.now());
    };
    const resize = new ResizeObserver(refresh);
    resize.observe(canvas);
    const theme = new MutationObserver(refresh);
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    preference.addEventListener("change", refresh);
    refresh();
    return () => {
      cancelAnimationFrame(frame);
      resize.disconnect();
      theme.disconnect();
      preference.removeEventListener("change", refresh);
    };
  }, [count, phase, sides, valueKey]);

  return (
    <canvas
      ref={canvasRef}
      className={cn("h-[7.25rem] min-w-0 flex-1", className)}
      aria-hidden="true"
    />
  );
});

function createSpecs(sides: number, count: number, values?: readonly number[]): DieSpec[] {
  if (sides !== 100)
    return Array.from({ length: count }, (_, index) => ({ sides, value: values?.[index] }));
  return Array.from({ length: count }, (_, index) => [
    { sides: 10, digit: "tens" as const, value: values?.[index] },
    { sides: 10, digit: "units" as const, value: values?.[index] },
  ]).flat();
}

export function dieFor({ sides, digit, value }: DieSpec, index: number, phase: DiceTrayPhase) {
  const faces = meshFor(sides);
  const preview = digit ? 42 : sides - ((index + (sides === 6 ? 1 : 0)) % sides);
  const labels = faceLabelsFor(sides, preview, digit, phase, 0, 0, faces.length);
  const result = faceLabelsFor(sides, value ?? preview, digit, phase, 0, 0, faces.length);
  // 整颗骰子转向结果面，保留相邻面的数字和朝向。非标准面数沿用数字方块。
  if (sides !== faces.length) return { faces, labels: result };
  const target = faces[labels.indexOf(result[0]!)];
  if (!target) return { faces, labels: result };
  if (target === faces[0]) return { faces, labels };
  const front = faces[0]!;
  const align = (p: Vec3) =>
    add(
      add(scale(front.right, dot(p, target.right)), scale(front.up, dot(p, target.up))),
      scale(front.normal, dot(p, target.normal)),
    );
  return { faces: alignFaces(faces, align), labels };
}

function layoutDice(width: number, height: number, count: number, paired: boolean) {
  // 每格预留外接球、横向晃动、抛物线顶点和接触阴影的空间。
  let columns = count;
  let radius = 0;
  for (let n = count; n > 0; n -= paired ? 2 : 1) {
    const fit = Math.min(width / (2.4 * n), height / (2.9 * Math.ceil(count / n)));
    if (fit > radius) {
      columns = n;
      radius = fit;
    }
  }
  const rows = Math.ceil(count / columns);
  return Array.from({ length: count }, (_, index) => {
    const row = Math.floor(index / columns);
    const rowCount = Math.min(columns, count - row * columns);
    return {
      x: width / 2 + ((index % columns) - (rowCount - 1) / 2) * radius * 2.4,
      y: height / 2 + (row - (rows - 1) / 2) * radius * 2.9,
      radius,
      travel: radius ? Math.min(0.55, (width / radius - rowCount * 2.4) / 2 + 0.12) : 0,
    };
  });
}

function arc(t: number) {
  return 4 * t * (1 - t);
}

interface Pose {
  turn: (point: Vec3) => Vec3;
  lift: number;
  dx: number;
}

function idlePose(phase: DiceTrayPhase, elapsed: number, index: number, sides: number): Pose {
  const direction = index % 2 ? -1 : 1;
  const time = elapsed / 1000 + index * 1.73;
  let lift = 0,
    dx = 0;
  const rotation: Vec3 = [0, 0, 0];
  if (phase === "waiting") {
    const wave = Math.sin(time * 2);
    lift = 0.14 + wave * 0.05;
    const tilted = sides === 6 || sides === 10 || sides === 100;
    rotation[0] = (tilted ? 0.01 : 0.13) + wave * 0.06;
    rotation[1] = direction * ((tilted ? 0.08 : 0.18) + Math.cos(time * 2) * 0.07);
    rotation[2] = direction * (tilted ? 0.045 : 0.08);
  } else if (phase === "shaking") {
    const wave = Math.sin(time * 19);
    dx = wave * 0.115;
    lift = 0.15 + wave * wave * 0.05;
    rotation[0] = 0.32 * Math.cos(time * 19);
    rotation[1] = direction * 0.5 * wave;
    rotation[2] = wave * 0.18;
  }
  if (sides === 100) {
    rotation[1] += direction * 0.075;
    rotation[2] += direction * 0.045;
  }
  return { turn: (p) => rotate(p, rotation), lift, dx };
}

interface HeldDie {
  pose: Pose;
  face: Face;
}

function releaseFor(index: number, sides: number, preview: Face, held?: HeldDie) {
  const previous = held?.pose;
  const rest = idlePose("settled", 0, index, sides);
  const seed = Math.random();
  const direction = index % 2 ? -1 : 1;
  let axis = normalize([0.58 + seed, direction * (1.2 - 0.72 * seed), 0.38 + 0.25 * seed]);
  let angle = 1.2 + seed;
  if (held && previous) {
    const front = held.face;
    // 用预览数字所在面的基向量还原出手姿态，避免切换阶段时骰子瞬间翻面。
    const a = rest.turn(preview.right),
      b = rest.turn(preview.up),
      c = rest.turn(preview.normal);
    const x = previous.turn(front.right),
      y = previous.turn(front.up),
      z = previous.turn(front.normal);
    const skew = add(add(cross(a, x), cross(b, y)), cross(c, z));
    angle = Math.acos(clamp((dot(a, x) + dot(b, y) + dot(c, z) - 1) / 2, -1, 1));
    if (length(skew) > 0.00001) axis = normalize(skew);
    else if (angle > Math.PI / 2) {
      // 旋转半周时叉积抵消，取沿转轴投影最长的一对基向量。
      axis = normalize([add(a, x), add(b, y), add(c, z)].sort((l, r) => length(r) - length(l))[0]!);
    }
  }
  return { rest, previous, axis, angle, direction, duration: THROW_MS * (0.91 + 0.18 * seed) };
}

function throwPose(roll: ReturnType<typeof releaseFor>, t: number, travel: number): Pose {
  const { previous, axis, direction, angle, rest } = roll;
  // 回带、出手、三次触桌。反弹高度随腾空时间的平方衰减。
  const pull = Math.min(t / 0.13, 1);
  const flight = clamp((t - 0.13) / 0.38, 0, 1);
  const bounce = clamp((t - 0.51) / 0.2, 0, 1);
  const hop = clamp((t - 0.71) / 0.105, 0, 1);
  const settle = clamp((t - 0.815) / 0.185, 0, 1);
  const rock = hop * Math.cos(settle * TAU * 1.25) * (1 - settle) ** 2;
  const lift =
    (previous?.lift ?? 0.14) * (1 - pull) +
    0.22 * (pull - flight) +
    0.36 * arc(flight) +
    0.1 * arc(bounce) +
    0.028 * arc(hop);
  const draw = pull * pull * (3 - 2 * pull);
  const dx =
    (previous?.dx ?? 0) * (1 - draw) +
    travel * (-draw + 0.72 * flight + 0.24 * bounce + 0.04 * hop);
  // 出手前匀加速，空中保持角速度，触桌时损失角动量并改变滚动方向。
  const remaining = 1 - (0.065 * pull ** 2 + 0.38 * flight) / 0.445;
  const spin =
    (TAU + angle - 2.16) * remaining + 2.16 * (1 - bounce) + 0.62 * (bounce - hop) - 0.12 * rock;
  const deflection: Vec3 = [0, 0, direction * 0.14 * (hop - bounce)];
  const cos = Math.cos(spin),
    sin = Math.sin(spin);
  const turn = (point: Vec3) => {
    const p = rest.turn(point);
    const rotated = add(
      add(scale(p, cos), scale(cross(axis, p), sin)),
      scale(axis, dot(axis, p) * (1 - cos)),
    );
    return rotate(rotated, deflection);
  };
  return { turn, lift, dx };
}

function drawDie(
  ctx: CanvasRenderingContext2D,
  faces: Face[],
  labels: string[],
  { sides, digit }: DieSpec,
  { turn, lift }: Pose,
  dark: boolean,
) {
  const cube = sides === 6;
  const kite = sides === 10;
  const perspective = cube || kite ? 1 / 5.4 : 0;
  const project = (p: Vec3) => scale(p, 1 / (1 - p[2] * perspective));
  const visible = faces
    .map((face, index) => {
      const normal = turn(face.normal);
      const center = turn(face.center);
      const view = sub([0, 0, 1], scale(center, perspective));
      return { face, index, normal, center, facing: dot(normal, normalize(view)) };
    })
    .filter(({ facing }) => facing > 0.0001)
    .sort((a, b) => a.facing - b.facing);
  const polygons = visible.map(({ face }) => face.points.map((point) => project(turn(point))));
  const hull = silhouette(polygons.flat());
  // 质心只沿投掷轨迹平移，旋转时变化的最低点只影响接触阴影。
  ctx.translate(0, 0.08 - lift);
  const bottom = Math.min(...hull.map((point) => point[1]));
  const contact = clamp(1 - lift / 0.18, 0, 1);
  ctx.save();
  ctx.translate(0, lift + 0.92 * (1 - contact) - bottom * contact);
  ctx.scale(0.86 + lift * 0.32, 0.145 + lift * 0.21);
  const shadow = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
  shadow.addColorStop(0, dark ? "rgba(0,0,0,.75)" : "rgba(0,0,0,.3)");
  shadow.addColorStop(1, "rgba(0,0,0,0)");
  ctx.globalAlpha = 1 / (1 + 5 * lift);
  ctx.fillStyle = shadow;
  ctx.fillRect(-1, -1, 2, 2);
  ctx.restore();
  // 只给投影的外轮廓倒圆角。共用棱和三面交点保留同一组坐标。
  ctx.beginPath();
  const last = hull.at(-1)!;
  ctx.moveTo((last[0] + hull[0]![0]) / 2, -(last[1] + hull[0]![1]) / 2);
  for (const [i, [x, y]] of hull.entries()) {
    const prev = hull[(i + hull.length - 1) % hull.length]!;
    const next = hull[(i + 1) % hull.length]!;
    const round = cube ? 0.16 : 0.055;
    ctx.lineTo(x + (prev[0] - x) * round, -y - (prev[1] - y) * round);
    ctx.quadraticCurveTo(x, -y, x + (next[0] - x) * round, -y - (next[1] - y) * round);
  }
  ctx.closePath();
  ctx.clip();
  ctx.fillStyle = dark ? "#51555e" : "#373b42";
  ctx.fill();
  for (const [i, { face, index, normal, center, facing }] of visible.entries()) {
    const points = polygons[i]!;
    const [nx, ny, nz] = normal;
    const light = -nx * 0.45 + ny * 0.7 + nz * 0.52;
    const tone = (dark ? 29 : 20) + light * 16 + (digit === "tens" ? 3 : 0);
    const material = ctx.createLinearGradient(-0.4, -0.9, 0.4, 0.9);
    material.addColorStop(0, `hsl(220 7% ${tone + 13}%)`);
    material.addColorStop(0.55, `hsl(220 6% ${tone}%)`);
    material.addColorStop(1, `hsl(220 7% ${tone - 7}%)`);
    ctx.beginPath();
    for (const [x, y] of points) ctx.lineTo(x, -y);
    ctx.closePath();
    ctx.fillStyle = material;
    ctx.fill();
    ctx.save();
    ctx.clip();
    if (cube) {
      for (const [j, [x, y]] of points.entries()) {
        const [x2, y2] = points[(j + 1) % points.length]!;
        const size = Math.hypot(x2 - x, y2 - y);
        if (size < 0.0001) continue;
        const dx = (y2 - y) / size,
          dy = (x2 - x) / size;
        const width = 0.025 + 0.055 * facing;
        const bevel = ctx.createLinearGradient(x, -y, x + dx * width, -y + dy * width);
        const strength = 0.17 + 0.075 * (dx + dy);
        bevel.addColorStop(0, `rgba(255,255,255,${strength})`);
        bevel.addColorStop(0.35, `rgba(255,255,255,${strength * 0.32})`);
        bevel.addColorStop(1, "rgba(255,255,255,0)");
        ctx.fillStyle = bevel;
        ctx.fill();
      }
    } else {
      const edge = ctx.createLinearGradient(-0.35, -0.8, 0.35, 0.8);
      edge.addColorStop(0, "rgba(255,255,255,.4)");
      edge.addColorStop(1, "rgba(255,255,255,.1)");
      ctx.strokeStyle = edge;
      ctx.lineWidth = 0.018;
      ctx.stroke();
    }
    const threshold = cube ? 0.19 : kite ? 0.3 : 0.18;
    const opaque = cube || faces.length === 4 ? 0.79 : 0.95;
    const alpha = clamp((facing - threshold) / (opaque - threshold), 0, 1);
    if (alpha > 0) {
      const right = turn(face.right);
      const up = turn(face.up);
      // 在刻字或每个点的实际位置求透视投影的切线，远侧的点也随面收缩。
      const place = (p: Vec3) => {
        const [x, y] = project(p);
        const tangent = (axis: Vec3) =>
          scale(add(axis, scale([x, y, 0], axis[2] * perspective)), 1 / (1 - p[2] * perspective));
        const r = tangent(right);
        const u = tangent(up);
        ctx.transform(r[0], -r[1], -u[0], u[1], x, -y);
      };
      ctx.globalAlpha = cube ? alpha ** 1.22 : kite ? alpha ** 2.3 : alpha ** 2;
      const label = labels[index]!;
      const dots = cube && pips[Number(label)];
      if (dots) {
        const radius = dots.length === 1 ? 0.14 : 0.106;
        for (const [dx, dy] of dots) {
          ctx.save();
          place(add(center, add(scale(right, dx * 0.305), scale(up, -dy * 0.305))));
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
        place(center);
        const size =
          face.inset *
          (label.length > 1 ? (kite ? 1.21 : 1.33) : kite ? 1.52 : 1.68) *
          (0.75 + 0.25 * alpha);
        if (points.length === 3) ctx.translate(0, face.inset * 0.07);
        ctx.scale(size / 100, size / 100);
        ctx.font = "700 100px system-ui, sans-serif";
        ctx.textAlign = "center";
        ctx.fillStyle = "#fafafa";
        const metrics = ctx.measureText(label);
        ctx.fillText(
          label,
          (metrics.actualBoundingBoxLeft - metrics.actualBoundingBoxRight) / 2,
          (metrics.actualBoundingBoxAscent - metrics.actualBoundingBoxDescent) / 2,
          132,
        );
      }
    }
    ctx.restore();
  }
}

function silhouette(points: Vec3[]) {
  points.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const chain = () => {
    const result: Vec3[] = [];
    for (const p of points) {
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
  const lower = chain();
  points.reverse();
  return lower.concat(chain());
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
  const result =
    digit === "tens"
      ? Math.floor(((value ?? 0) % 100) / 10)
      : digit === "units"
        ? (value ?? 0) % 10
        : (value ?? sides) - 1;
  // 对面按逆序存放，交换结果面时也交换对应的背面，保持对面点数之和不变。
  const numbers = Array.from({ length: faceCount }, (_, i) => i % sides);
  if (sides === faceCount && result >= 0 && result < sides) {
    const opposite = (index: number) => sides - 1 - index;
    [numbers[frontIndex], numbers[result]] = [result, frontIndex];
    if (opposite(frontIndex) !== result) {
      numbers[opposite(frontIndex)] = opposite(result);
      numbers[opposite(result)] = opposite(frontIndex);
    }
  } else {
    numbers[frontIndex] = result;
  }
  return numbers.map((number) =>
    digit === "tens" ? `${number}0` : String(digit ? number : number + 1),
  );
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

function rotate(vertex: Vec3, rotation: Vec3): Vec3 {
  let [x, y, z] = vertex;
  const [rx, ry, rz] = rotation;
  const cosy = Math.cos(ry),
    siny = Math.sin(ry);
  [x, z] = [x * cosy - z * siny, x * siny + z * cosy];
  const cosx = Math.cos(rx),
    sinx = Math.sin(rx);
  [y, z] = [y * cosx - z * sinx, y * sinx + z * cosx];
  const cosz = Math.cos(rz),
    sinz = Math.sin(rz);
  return [x * cosz - y * sinz, x * sinz + y * cosz, z];
}
function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value));
}
function add(a: Vec3, b: Vec3): Vec3 {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}
function sub(a: Vec3, b: Vec3): Vec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}
function scale(a: Vec3, value: number): Vec3 {
  return [a[0] * value, a[1] * value, a[2] * value];
}
function dot(a: Vec3, b: Vec3) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}
function cross(a: Vec3, b: Vec3): Vec3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}
function length(a: Vec3) {
  return Math.hypot(a[0], a[1], a[2]);
}
function normalize(a: Vec3): Vec3 {
  const value = length(a) || 1;
  return scale(a, 1 / value);
}

const meshes = new Map<number, Face[]>();

function meshFor(sides: number): Face[] {
  const shape = [4, 6, 8, 10, 12, 20].includes(sides) ? sides : 6;
  const cached = meshes.get(shape);
  if (cached) return cached;
  const vertices = verticesFor(shape);
  const radius = Math.max(...vertices.map(length));
  const points = vertices.map((v) => scale(v, 1 / radius));
  const faces: Face[] = [];
  // 支撑平面上的所有共面顶点构成一个面，按法线去重后沿周向排列。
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
          // 沿长对角线平分风筝面，两个等面积三角形的重心取平均。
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
  // 把第一个面的局部坐标系作为落定姿态，所有刚体旋转都相对于它。
  const front = faces[0]!;
  // 落定时保留立方体的顶面、风筝面下方的两条斜棱和四面体的侧面。
  const tilt: Vec3 =
    shape === 6
      ? [0.37, 0.42, 0.055]
      : shape === 10
        ? [-0.235, 0, 0]
        : shape === 4
          ? [0, -0.66, 0]
          : [0, 0, 0];
  const align = (p: Vec3): Vec3 =>
    rotate([dot(p, front.right), dot(p, front.up), dot(p, front.normal)], tilt);
  const aligned = alignFaces(faces, align);
  meshes.set(shape, aligned);
  return aligned;
}

function alignFaces(faces: Face[], align: (p: Vec3) => Vec3) {
  return faces.map((face) => ({
    points: face.points.map(align),
    center: align(face.center),
    normal: align(face.normal),
    right: align(face.right),
    up: align(face.up),
    inset: face.inset,
  }));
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
