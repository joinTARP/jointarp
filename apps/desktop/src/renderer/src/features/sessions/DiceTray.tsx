import { cn } from "cn";
import { memo, useEffect, useRef, useState } from "react";

/** waiting：待掷浮动，shaking：摇晃，throwing：翻滚弹跳，settled：展示结果。 */
export type DiceTrayPhase = "waiting" | "shaking" | "throwing" | "settled";

const THROW_MS = 1_180;
const TAU = Math.PI * 2;
type Vec3 = [number, number, number];
type Face = number[];
interface Mesh {
  vertices: Vec3[];
  faces: Face[];
}
interface DieSpec {
  sides: number;
  digit?: "tens" | "units";
  value?: number;
}
interface DieState {
  x: number;
  y: number;
  seed: number;
  rotation: Vec3;
  finalRotation: Vec3;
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
  const callbackRef = useRef(onSettled);
  callbackRef.current = onSettled;
  const valueKey = values?.join(",") ?? "";
  const reduced = useReducedMotionPreference();

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const context = canvas.getContext("2d");
    if (!context) return;
    const specs = createSpecs(sides, count, values);
    const physical = specs.length;
    const size = dieSize(physical);
    const meshCache = new Map<number, Mesh>();
    const states: DieState[] = specs.map((_, index) => ({
      x: 0,
      y: 0,
      seed: index * 17.31 + sides * 3.7,
      rotation: [0, 0, 0],
      finalRotation: [noise(index, 7) * TAU, noise(index, 8) * TAU, noise(index, 9) * TAU],
    }));
    const started = performance.now();
    let frame = 0;
    let settledSent = false;
    let width = 360;
    let height = Math.max(92, size * 1.95);

    const resize = () => {
      const nextWidth = Math.max(160, canvas.clientWidth || 360);
      const nextHeight = Math.max(92, canvas.clientHeight || size * 1.95);
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      if (
        canvas.width !== Math.round(nextWidth * dpr) ||
        canvas.height !== Math.round(nextHeight * dpr)
      ) {
        canvas.width = Math.round(nextWidth * dpr);
        canvas.height = Math.round(nextHeight * dpr);
        context.setTransform(dpr, 0, 0, dpr, 0, 0);
      }
      width = nextWidth;
      height = nextHeight;
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(canvas);

    const render = (now: number) => {
      const elapsed = now - started;
      const layout = layoutDice(width, height, physical, size);
      context.clearRect(0, 0, width, height);
      context.fillStyle = "rgba(15, 23, 42, 0.045)";
      context.fillRect(0, 0, width, height);
      let allThrown = true;
      specs.forEach((spec, index) => {
        const state = states[index];
        const place = layout[index];
        if (!state || !place) return;
        const delay = Math.min(index * 54, 360);
        const local = reduced ? 1 : clamp((elapsed - delay) / THROW_MS, 0, 1);
        if (phase === "throwing" && local < 1) allThrown = false;
        const motion = motionState(phase, local, elapsed, state, place, reduced);
        state.rotation = motion.rotation;
        state.x = motion.x;
        state.y = motion.y;
        drawShadow(context, motion.x, place.ground, size, motion.height);
        const mesh = meshCache.get(spec.sides) ?? meshFor(spec.sides);
        meshCache.set(spec.sides, mesh);
        drawDie(context, mesh, spec, state, motion.height, size, place.ground, phase, local);
      });
      if (phase === "throwing" && allThrown && !settledSent) {
        settledSent = true;
        callbackRef.current?.();
      }
      frame = requestAnimationFrame(render);
    };
    frame = requestAnimationFrame(render);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [count, phase, reduced, sides, valueKey]);

  return (
    <canvas
      ref={canvasRef}
      className={cn("h-[7.25rem] min-w-0 flex-1 rounded-lg", className)}
      aria-hidden="true"
    />
  );
});

function useReducedMotionPreference() {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    const query = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => {
      setReduced(query.matches);
    };
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  return reduced;
}

function createSpecs(sides: number, count: number, values?: readonly number[]): DieSpec[] {
  if (sides !== 100)
    return Array.from({ length: count }, (_, index) => ({ sides, value: values?.[index] }));
  return Array.from({ length: count }, (_, index) => [
    { sides: 10, digit: "tens" as const, value: values?.[index] },
    { sides: 10, digit: "units" as const, value: values?.[index] },
  ]).flat();
}
function dieSize(count: number) {
  if (count === 1) return 64;
  if (count <= 3) return 56;
  if (count <= 6) return 46;
  if (count <= 12) return 38;
  return 32;
}
function layoutDice(width: number, height: number, count: number, size: number) {
  const gap = Math.max(5, size * 0.2);
  const columns = Math.max(1, Math.floor((width + gap) / (size + gap)));
  const rows = Math.ceil(count / columns);
  const rowHeight = Math.min(size * 1.45, (height - 8) / rows);
  return Array.from({ length: count }, (_, index) => {
    const column = index % columns;
    const row = Math.floor(index / columns);
    const rowCount = Math.min(columns, count - row * columns);
    const rowWidth = rowCount * size + (rowCount - 1) * gap;
    return {
      x: (width - rowWidth) / 2 + column * (size + gap) + size / 2,
      ground: 8 + row * rowHeight + rowHeight * 0.74,
    };
  });
}

function motionState(
  phase: DiceTrayPhase,
  local: number,
  elapsed: number,
  state: DieState,
  place: { x: number; ground: number },
  reduced: boolean,
) {
  if (phase === "settled" || reduced)
    return { x: place.x, y: place.ground, height: 0, rotation: state.finalRotation };
  if (phase === "waiting") {
    const float = Math.sin(elapsed / 850 + state.seed) * 2;
    return {
      x: place.x + Math.sin(elapsed / 1100 + state.seed) * 1.5,
      y: place.ground + float,
      height: -float,
      rotation: [
        state.finalRotation[0] + float * 0.01,
        state.finalRotation[1] + float * 0.02,
        state.finalRotation[2],
      ] as Vec3,
    };
  }
  if (phase === "shaking") {
    const wobble = elapsed / 1000 + state.seed;
    const hop = Math.abs(Math.sin(wobble * 6)) * 5;
    return {
      x: place.x + Math.sin(wobble * 8) * 3,
      y: place.ground - hop,
      height: -hop,
      rotation: [wobble * 1.7, wobble * 1.3, Math.sin(wobble * 2) * 0.18] as Vec3,
    };
  }
  const eased = 1 - Math.pow(1 - local, 3);
  const bounce =
    local < 0.78 ? 0 : Math.sin(((local - 0.78) / 0.22) * Math.PI * 2) * (1 - local) * 9;
  const lift = Math.sin(Math.min(local, 1) * Math.PI) * 42 + Math.max(0, bounce);
  return {
    x: place.x + (1 - eased) * (noise(state.seed, 4) - 0.5) * 42,
    y: place.ground - lift,
    height: -lift,
    rotation: [
      state.finalRotation[0] + (1 - eased) * TAU * 2.2,
      state.finalRotation[1] + (1 - eased) * TAU * 2.8,
      state.finalRotation[2] + (1 - eased) * TAU * 1.7,
    ] as Vec3,
  };
}

function drawShadow(
  context: CanvasRenderingContext2D,
  x: number,
  ground: number,
  size: number,
  height: number,
) {
  const spread = size * (0.52 + Math.min(0.35, Math.abs(height) / 90));
  context.save();
  context.globalAlpha = Math.max(0.12, 0.34 - Math.abs(height) / 180);
  context.filter = "blur(3px)";
  context.fillStyle = "#020617";
  context.beginPath();
  context.ellipse(x, ground + 3, spread, size * 0.13, 0, 0, TAU);
  context.fill();
  context.restore();
}
function drawDie(
  context: CanvasRenderingContext2D,
  mesh: Mesh,
  spec: DieSpec,
  state: DieState,
  height: number,
  size: number,
  ground: number,
  phase: DiceTrayPhase,
  local: number,
) {
  const projected = mesh.vertices.map((vertex) =>
    project(vertex, state.rotation, state.x, ground + height, size),
  );
  const visibleFaces = mesh.faces
    .map((face, index) => ({
      face,
      index,
      depth: average(face.map((point) => projected[point]!.z)),
    }))
    .sort((a, b) => a.depth - b.depth);
  const front = visibleFaces.at(-1)?.index ?? 0;
  const labels = faceLabelsFor(
    spec.sides,
    spec.value,
    spec.digit,
    phase,
    local,
    front,
    mesh.faces.length,
  );
  for (const { face, index } of visibleFaces) {
    const points = face
      .map((vertex) => projected[vertex])
      .filter((point): point is NonNullable<typeof point> => Boolean(point));
    if (points.length < 3) continue;
    const normal = faceNormal(face, mesh.vertices, state.rotation);
    const light = clamp(0.46 + normal[1] * 0.18 + normal[2] * 0.56, 0.24, 1);
    context.save();
    context.beginPath();
    context.moveTo(points[0]!.x, points[0]!.y);
    for (const point of points.slice(1)) context.lineTo(point.x, point.y);
    context.closePath();
    context.fillStyle = `hsl(215 64% ${Math.round(29 + light * 29)}%)`;
    context.strokeStyle = `rgba(226,232,240,${0.18 + light * 0.28})`;
    context.lineWidth = Math.max(1, size * 0.035);
    context.shadowColor = "rgba(2, 6, 23, 0.28)";
    context.shadowBlur = size * 0.08;
    context.fill();
    context.stroke();
    context.restore();
    if (normal[2] < -0.05 && index !== front) continue;
    const center = averagePoint(points);
    const label = labels[index] ?? "?";
    drawFaceLabel(
      context,
      label,
      center.x,
      center.y,
      size,
      spec.sides === 6 && index === front ? faceBounds(points) : undefined,
    );
  }
}
function drawFaceLabel(
  context: CanvasRenderingContext2D,
  label: string,
  x: number,
  y: number,
  size: number,
  bounds?: { width: number; height: number },
) {
  context.save();
  context.fillStyle = "rgba(241,245,249,0.96)";
  context.shadowColor = "rgba(2,6,23,0.55)";
  context.shadowBlur = 2;
  if (bounds && /^[1-6]$/.test(label)) {
    const pipSize = Math.max(1.5, Math.min(bounds.width, bounds.height) * 0.075);
    for (const [dx, dy] of pips(Number(label))) {
      context.beginPath();
      context.arc(x + dx * bounds.width, y + dy * bounds.height, pipSize, 0, TAU);
      context.fill();
    }
  } else {
    context.font = `700 ${Math.max(10, size * 0.28)}px ui-sans-serif, system-ui, sans-serif`;
    context.textAlign = "center";
    context.textBaseline = "middle";
    context.fillText(label, x, y);
  }
  context.restore();
}
export function faceLabelsFor(
  sides: number,
  value: number | undefined,
  digit: "tens" | "units" | undefined,
  phase: DiceTrayPhase,
  local: number,
  frontIndex: number,
  faceCount: number,
) {
  return Array.from({ length: faceCount }, (_, faceIndex) => {
    const front = faceIndex === frontIndex;
    const showResult = front && (phase === "settled" || (phase === "throwing" && local > 0.86));
    const random = 1 + Math.floor(noise(faceIndex + local * 100, sides) * sides);
    const fallback = value !== undefined && random === value ? (random % sides) + 1 : random;
    return faceLabel(showResult && value !== undefined ? value : fallback, digit);
  });
}

function faceLabel(value: number, digit?: "tens" | "units") {
  if (digit === "tens") return `${Math.floor((value % 100) / 10)}0`;
  if (digit === "units") return String(value % 10);
  return String(value);
}
function faceBounds(points: { x: number; y: number }[]) {
  const xs = points.map((point) => point.x);
  const ys = points.map((point) => point.y);
  return { width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) };
}
function pips(value: number): [number, number][] {
  const rows: Record<number, [number, number][]> = {
    1: [[0, 0]],
    2: [
      [-0.22, -0.22],
      [0.22, 0.22],
    ],
    3: [
      [-0.22, -0.22],
      [0, 0],
      [0.22, 0.22],
    ],
    4: [
      [-0.22, -0.22],
      [0.22, -0.22],
      [-0.22, 0.22],
      [0.22, 0.22],
    ],
    5: [
      [-0.22, -0.22],
      [0.22, -0.22],
      [0, 0],
      [-0.22, 0.22],
      [0.22, 0.22],
    ],
    6: [
      [-0.22, -0.25],
      [0.22, -0.25],
      [-0.22, 0],
      [0.22, 0],
      [-0.22, 0.25],
      [0.22, 0.25],
    ],
  };
  return rows[value] ?? rows[1]!;
}

function meshFor(sides: number): Mesh {
  if (sides === 6) return cubeMesh();
  if (sides === 4)
    return convexMesh([
      [1, 1, 1],
      [1, -1, -1],
      [-1, 1, -1],
      [-1, -1, 1],
    ]);
  if (sides === 8)
    return convexMesh([
      [1, 0, 0],
      [-1, 0, 0],
      [0, 1, 0],
      [0, -1, 0],
      [0, 0, 1],
      [0, 0, -1],
    ]);
  if (sides === 10) return bipyramidMesh(5);
  if (sides === 12) return bipyramidMesh(6);
  if (sides === 20) {
    const phi = (1 + Math.sqrt(5)) / 2;
    return convexMesh([
      [0, 1, phi],
      [0, -1, phi],
      [0, 1, -phi],
      [0, -1, -phi],
      [1, phi, 0],
      [-1, phi, 0],
      [1, -phi, 0],
      [-1, -phi, 0],
      [phi, 0, 1],
      [phi, 0, -1],
      [-phi, 0, 1],
      [-phi, 0, -1],
    ]);
  }
  return bipyramidMesh(6);
}
function cubeMesh(): Mesh {
  return {
    vertices: [
      [-1, -1, -1],
      [1, -1, -1],
      [1, 1, -1],
      [-1, 1, -1],
      [-1, -1, 1],
      [1, -1, 1],
      [1, 1, 1],
      [-1, 1, 1],
    ],
    faces: [
      [0, 1, 2, 3],
      [4, 7, 6, 5],
      [0, 4, 5, 1],
      [3, 2, 6, 7],
      [1, 5, 6, 2],
      [0, 3, 7, 4],
    ],
  };
}
function bipyramidMesh(ringCount: number): Mesh {
  const vertices: Vec3[] = [
    [0, 1.25, 0],
    [0, -1.25, 0],
  ];
  for (let index = 0; index < ringCount; index += 1) {
    const angle = (index / ringCount) * TAU;
    vertices.push([Math.cos(angle), 0, Math.sin(angle)]);
  }
  const faces: Face[] = [];
  for (let index = 0; index < ringCount; index += 1) {
    const next = 2 + ((index + 1) % ringCount);
    faces.push([0, 2 + index, next], [1, next, 2 + index]);
  }
  return { vertices, faces };
}
function convexMesh(vertices: Vec3[]): Mesh {
  const faces: Face[] = [];
  for (let a = 0; a < vertices.length - 2; a += 1)
    for (let b = a + 1; b < vertices.length - 1; b += 1)
      for (let c = b + 1; c < vertices.length; c += 1) {
        const normal = cross(sub(vertices[b]!, vertices[a]!), sub(vertices[c]!, vertices[a]!));
        if (length(normal) < 0.001) continue;
        let positive = false;
        let negative = false;
        for (let index = 0; index < vertices.length; index += 1) {
          if (index === a || index === b || index === c) continue;
          const side = dot(normal, sub(vertices[index]!, vertices[a]!));
          positive ||= side > 0.001;
          negative ||= side < -0.001;
        }
        if (positive && negative) continue;
        const center = scale(add(add(vertices[a]!, vertices[b]!), vertices[c]!), 1 / 3);
        faces.push(dot(normal, center) < 0 ? [a, c, b] : [a, b, c]);
      }
  return { vertices, faces };
}
function project(vertex: Vec3, rotation: Vec3, x: number, y: number, size: number) {
  const rotated = rotate(vertex, rotation);
  const perspective = 5 / (5 - rotated[2] * 0.72);
  const scale = size * 0.47 * perspective;
  return { x: x + rotated[0] * scale, y: y - rotated[1] * scale, z: rotated[2] * perspective };
}
function faceNormal(face: Face, vertices: Vec3[], rotation: Vec3): Vec3 {
  const a = rotate(vertices[face[0]!]!, rotation);
  const b = rotate(vertices[face[1]!]!, rotation);
  const c = rotate(vertices[face[2]!]!, rotation);
  return normalize(cross(sub(b, a), sub(c, a)));
}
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
function noise(index: number, salt: number) {
  const x = Math.sin(index * 12.9898 + salt * 78.233) * 43758.5453;
  return x - Math.floor(x);
}
function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value));
}
function average(values: number[]) {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}
function averagePoint(points: { x: number; y: number }[]) {
  return { x: average(points.map((point) => point.x)), y: average(points.map((point) => point.y)) };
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
