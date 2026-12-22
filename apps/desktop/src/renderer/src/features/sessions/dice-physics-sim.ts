import * as CANNON from "cannon-es";

import {
  CAMERA_DIR,
  CAMERA_DIST,
  TAU,
  add,
  clamp,
  cross,
  dot,
  mapFaceLabels,
  normalize,
  quatFromAxisAngle,
  quatFromTo,
  quatMultiply,
  quatSlerp,
  rawMeshFor,
  rotateVecByQuat,
  scale,
  sub,
  supportHeightFor,
  supportedShape,
  uprightTwistForFace,
  type DieFrame,
  type DieSpec,
  type ImpactEvent,
  type Quat,
  type SimulatedDie,
  type ThrowSimulation,
  type TrayBounds,
  type Vec3,
} from "./dice-physics";

const cannonShapes = new Map<number, CANNON.Shape>();

/** 构建与 rawMeshFor(sides) 严格一致的 cannon-es 刚体碰撞形状。 */
function cannonShapeFor(sides: number): CANNON.Shape {
  const shape = supportedShape(sides);
  const cached = cannonShapes.get(shape);
  if (cached) return cached;
  if (shape === 6) {
    const half = 1 / Math.sqrt(3);
    const box = new CANNON.Box(new CANNON.Vec3(half, half, half));
    cannonShapes.set(shape, box);
    return box;
  }
  const faces = rawMeshFor(shape);
  const vertices: CANNON.Vec3[] = [];
  const findVertex = (p: Vec3) => {
    const index = vertices.findIndex(
      (v) =>
        Math.abs(v.x - p[0]) < 1e-4 && Math.abs(v.y - p[1]) < 1e-4 && Math.abs(v.z - p[2]) < 1e-4,
    );
    if (index >= 0) return index;
    vertices.push(new CANNON.Vec3(p[0], p[1], p[2]));
    return vertices.length - 1;
  };
  const faceIndices: number[][] = faces.map((face) => {
    const ring = face.points.map(findVertex);
    // cannon-es 要求外法线遵循右手逆时针 (CCW) 顶点绕序。
    const p0 = face.points[0]!;
    const p1 = face.points[1]!;
    const p2 = face.points[2]!;
    const winding = cross(sub(p1, p0), sub(p2, p0));
    if (dot(winding, face.normal) < 0) ring.reverse();
    return ring;
  });
  const poly = new CANNON.ConvexPolyhedron({ vertices, faces: faceIndices });
  cannonShapes.set(shape, poly);
  return poly;
}

const GROUP_FLOOR = 1;
const GROUP_WALL_OTHER = 2;
const GROUP_WALL_ENTRY = 4;
const GROUP_DICE = 8;

const SIM_STEP = 1 / 120;
const RECORD_FPS = 60;
const SUBSTEPS = Math.round(1 / (RECORD_FPS * SIM_STEP));
const MAX_SIM_SECONDS = 1.75;
const MIN_SIM_SECONDS = 0.65;

function createRng(seed: number) {
  let state = seed >>> 0 || 0x9e3779b9;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x100000000;
  };
}

/**
 * 使用 cannon-es 同步预模拟整场投掷（耗时 ~1-3ms）：
 * 1. 骰子从卡片外部高空斜抛飞入托盘；
 * 2. 越过入口后合上单向入口围墙，在托盘内真撞击、反弹、互撞并滚停；
 * 3. 读取最终自然朝上/朝向相机的面，无痕映射到后端给出的真实点数。
 */
export function simulateThrow(
  specs: readonly DieSpec[],
  tray: TrayBounds,
  options: { entrySide?: 1 | -1; seed?: number; releaseDelay?: number } = {},
): ThrowSimulation {
  const entrySide: 1 | -1 = options.entrySide ?? 1;
  const releaseDelay = Math.max(0, options.releaseDelay ?? 0);
  const baseSeed = options.seed ?? (Date.now() ^ Math.floor(Math.random() * 1e9)) >>> 0;

  let best: ThrowSimulation | null = null;
  for (let attempt = 0; attempt < 8; attempt++) {
    const run = runPhysicsAttempt(specs, tray, entrySide, releaseDelay, baseSeed + attempt * 7919);
    if (run.valid) return run.sim;
    best = run.sim;
  }
  return best!;
}

function runPhysicsAttempt(
  specs: readonly DieSpec[],
  tray: TrayBounds,
  entrySide: 1 | -1,
  releaseDelay: number,
  seed: number,
): { sim: ThrowSimulation; valid: boolean } {
  const rand = createRng(seed);
  const world = new CANNON.World({ gravity: new CANNON.Vec3(0, -44, 0) });
  world.broadphase = new CANNON.NaiveBroadphase();
  world.allowSleep = false;

  const floorMat = new CANNON.Material("floor");
  const wallMat = new CANNON.Material("wall");
  const dieMat = new CANNON.Material("die");

  world.addContactMaterial(
    new CANNON.ContactMaterial(dieMat, floorMat, { friction: 0.34, restitution: 0.38 }),
  );
  world.addContactMaterial(
    new CANNON.ContactMaterial(dieMat, wallMat, { friction: 0.22, restitution: 0.54 }),
  );
  world.addContactMaterial(
    new CANNON.ContactMaterial(dieMat, dieMat, { friction: 0.25, restitution: 0.48 }),
  );

  // 地面 y = 0
  const floorBody = new CANNON.Body({
    mass: 0,
    material: floorMat,
    collisionFilterGroup: GROUP_FLOOR,
    collisionFilterMask: GROUP_DICE,
  });
  floorBody.addShape(new CANNON.Plane());
  floorBody.quaternion.setFromEuler(-Math.PI / 2, 0, 0);
  world.addBody(floorBody);

  // 四面隐形托盘围墙（法线指向盘内）
  const addWall = (pos: Vec3, euler: Vec3, group: number, mat: CANNON.Material = wallMat) => {
    const wall = new CANNON.Body({
      mass: 0,
      material: mat,
      position: new CANNON.Vec3(pos[0], pos[1], pos[2]),
      collisionFilterGroup: group,
      collisionFilterMask: GROUP_DICE,
    });
    wall.addShape(new CANNON.Plane());
    wall.quaternion.setFromEuler(euler[0], euler[1], euler[2]);
    world.addBody(wall);
    return wall;
  };

  // 对侧内壁：迎面挡住冲过来的骰子并弹回盘中
  const farWall = addWall(
    [-entrySide * tray.halfX, 0, 0],
    [0, entrySide > 0 ? Math.PI / 2 : -Math.PI / 2, 0],
    GROUP_WALL_OTHER,
  );
  // 入场侧单向围墙：仅对已飞入盘内的骰子生效
  const entryWall = addWall(
    [entrySide * tray.halfX, 0, 0],
    [0, entrySide > 0 ? -Math.PI / 2 : Math.PI / 2, 0],
    GROUP_WALL_ENTRY,
  );
  // 后壁 (-Z) 与前壁 (+Z)
  const backWall = addWall([0, 0, -tray.halfZ], [0, 0, 0], GROUP_WALL_OTHER);
  const frontWall = addWall([0, 0, tray.halfZ], [0, Math.PI, 0], GROUP_WALL_OTHER);
  const walls = new Set<CANNON.Body>([farWall, entryWall, backWall, frontWall]);

  interface DieRunner {
    spec: DieSpec;
    body: CANNON.Body;
    delay: number;
    spawned: boolean;
    entered: boolean;
    spawnPos: CANNON.Vec3;
    spawnVel: CANNON.Vec3;
    spawnAngVel: CANNON.Vec3;
    spawnQuat: CANNON.Quaternion;
    frames: DieFrame[];
    lastImpactAt: number;
  }

  const impacts: ImpactEvent[] = [];
  const count = specs.length;
  const isPercentilePair = count === 2 && specs[0]?.digit === "tens" && specs[1]?.digit === "units";

  const runners: DieRunner[] = specs.map((spec, index) => {
    const shape = cannonShapeFor(spec.sides);
    const body = new CANNON.Body({
      mass: 1,
      material: dieMat,
      shape,
      linearDamping: 0.08,
      angularDamping: 0.14,
      collisionFilterGroup: GROUP_DICE,
      collisionFilterMask: GROUP_FLOOR | GROUP_WALL_OTHER | GROUP_DICE,
    });

    // 错峰入场：预留剪影手挥入释放时间，d100 个位略晚于十位制造悬念
    const delay =
      releaseDelay +
      (isPercentilePair
        ? index * 0.095
        : index * (count <= 3 ? 0.055 : 0.038) + (index === 0 ? 0 : rand() * 0.015));

    // 出生在卡片外侧的高空区域，俯冲甩入托盘
    const lateralSpread = count > 1 ? index / (count - 1) - 0.5 : 0;
    const x0 = entrySide * (tray.halfX + 4.3 + rand() * 1.6 + index * 0.35);
    const y0 = 4.6 + rand() * 1.4;
    const z0 = clamp(
      lateralSpread * Math.min(tray.halfZ * 0.65, 1.4) + (rand() - 0.5) * 1.1 - 0.55,
      -tray.halfZ * 0.85,
      tray.halfZ * 0.85,
    );

    // 瞄准托盘中偏对侧落点，约 0.28~0.34s 后第一下砸在桌面，随后带着动能撞向内壁或互撞
    const targetX = -entrySide * tray.halfX * (0.05 + rand() * 0.38);
    const targetZ = clamp(
      -lateralSpread * Math.min(tray.halfZ * 0.45, 0.9) + (rand() - 0.5) * tray.halfZ * 0.7,
      -tray.halfZ * 0.65,
      tray.halfZ * 0.65,
    );
    const flightTime = 0.27 + rand() * 0.06;
    const vx0 = (targetX - x0) / flightTime;
    const vy0 =
      (supportHeightFor(spec.sides) - y0 + 0.5 * 44 * flightTime * flightTime) / flightTime;
    const vz0 = (targetZ - z0) / flightTime;

    const spawnQuat = new CANNON.Quaternion();
    spawnQuat.setFromEuler(rand() * TAU, rand() * TAU, rand() * TAU);

    const spinSign = -entrySide;
    const spawnAngVel = new CANNON.Vec3(
      (rand() - 0.5) * 20,
      (rand() - 0.5) * 18,
      spinSign * (11 + rand() * 11),
    );

    const runner: DieRunner = {
      spec,
      body,
      delay,
      spawned: false,
      entered: false,
      spawnPos: new CANNON.Vec3(x0, y0, z0),
      spawnVel: new CANNON.Vec3(vx0, vy0, vz0),
      spawnAngVel,
      spawnQuat,
      frames: [],
      lastImpactAt: -1,
    };

    body.addEventListener(
      "collide",
      (event: { body: CANNON.Body; contact: CANNON.ContactEquation }) => {
        const speed = Math.abs(event.contact.getImpactVelocityAlongNormal());
        if (speed < 1.8) return;
        const now = world.time;
        if (now - runner.lastImpactAt < 0.045) return;
        runner.lastImpactAt = now;
        const kind: ImpactEvent["kind"] =
          event.body === floorBody ? "floor" : walls.has(event.body) ? "wall" : "die";
        impacts.push({
          time: now,
          x: body.position.x,
          z: body.position.z,
          strength: clamp((speed - 1.5) / 14, 0.12, 1),
          kind,
        });
      },
    );

    return runner;
  });

  const maxFrames = Math.ceil((MAX_SIM_SECONDS + releaseDelay) * RECORD_FPS);
  const minFrames = Math.ceil((MIN_SIM_SECONDS + releaseDelay) * RECORD_FPS);
  let settledStreak = 0;

  for (let frameIndex = 0; frameIndex < maxFrames; frameIndex++) {
    for (let sub = 0; sub < SUBSTEPS; sub++) {
      const simTime = world.time;
      for (const r of runners) {
        if (!r.spawned && simTime >= r.delay) {
          r.spawned = true;
          r.body.position.copy(r.spawnPos);
          r.body.velocity.copy(r.spawnVel);
          r.body.angularVelocity.copy(r.spawnAngVel);
          r.body.quaternion.copy(r.spawnQuat);
          world.addBody(r.body);
        }
        if (r.spawned && !r.entered) {
          // 整颗骰子完全跨过入口边线后，立即激活该骰子的入口围墙，阻止反弹飞出托盘。
          if (r.body.position.x * entrySide < tray.halfX - 1.05) {
            r.entered = true;
            r.body.collisionFilterMask |= GROUP_WALL_ENTRY;
          }
        }
      }
      world.step(SIM_STEP);
    }

    let allCalm = true;
    for (const r of runners) {
      if (!r.spawned) {
        r.frames.push({
          pos: [r.spawnPos.x, r.spawnPos.y, r.spawnPos.z],
          quat: [r.spawnQuat.x, r.spawnQuat.y, r.spawnQuat.z, r.spawnQuat.w],
          visible: false,
        });
        allCalm = false;
        continue;
      }
      const p = r.body.position;
      const q = r.body.quaternion;
      r.frames.push({
        pos: [p.x, p.y, p.z],
        quat: [q.x, q.y, q.z, q.w],
        visible: true,
      });
      const speed = r.body.velocity.length();
      const spin = r.body.angularVelocity.length();
      if (
        !r.entered ||
        speed > 0.09 ||
        spin > 0.18 ||
        p.y > supportHeightFor(r.spec.sides) + 0.35
      ) {
        allCalm = false;
      }
    }

    if (allCalm && frameIndex >= minFrames) {
      settledStreak++;
      if (settledStreak >= 5) break;
    } else {
      settledStreak = 0;
    }
  }

  // 校验每颗骰子是否安全落在托盘内部且平稳放平，并做末段 0.1s 贴平与结果面重映射
  let valid = true;
  const simulatedDice: SimulatedDie[] = runners.map((r) => {
    const faces = rawMeshFor(r.spec.sides);
    const shape = supportedShape(r.spec.sides);
    const last = r.frames.at(-1)!;
    const supportY = supportHeightFor(r.spec.sides);

    const inside =
      r.entered &&
      Math.abs(last.pos[0]) <= tray.halfX - 0.65 &&
      Math.abs(last.pos[2]) <= tray.halfZ - 0.65 &&
      last.pos[1] <= supportY + 0.25 &&
      !Number.isNaN(last.pos[0]) &&
      !Number.isNaN(last.quat[0]);

    let winFaceIndex = 0;
    let flatScore = -1;
    let snappedQuat: Quat = last.quat;

    const clampedPos: Vec3 = [
      clamp(last.pos[0], -(tray.halfX - 0.7), tray.halfX - 0.7),
      supportY,
      clamp(last.pos[2], -(tray.halfZ - 0.7), tray.halfZ - 0.7),
    ];

    if (shape === 4) {
      let bottomIndex = 0;
      let bottomDot = -2;
      for (let i = 0; i < faces.length; i++) {
        const d = dot(rotateVecByQuat(faces[i]!.normal, last.quat), [0, -1, 0]);
        if (d > bottomDot) {
          bottomDot = d;
          bottomIndex = i;
        }
      }
      flatScore = bottomDot;
      const bottomNormalWorld = rotateVecByQuat(faces[bottomIndex]!.normal, last.quat);
      const fix = quatFromTo(bottomNormalWorld, [0, -1, 0]);
      snappedQuat = quatMultiply(fix, last.quat);
      // 用真实透视视线选最正对相机的侧面作为结果展示面
      const camPosWorld = scale(CAMERA_DIR, CAMERA_DIST);
      let bestFacing = -2;
      for (let i = 0; i < faces.length; i++) {
        if (i === bottomIndex) continue;
        const centerWorld = add(clampedPos, rotateVecByQuat(faces[i]!.center, snappedQuat));
        const toCam = normalize(sub(camPosWorld, centerWorld));
        const facing = dot(rotateVecByQuat(faces[i]!.normal, snappedQuat), toCam);
        if (facing > bestFacing) {
          bestFacing = facing;
          winFaceIndex = i;
        }
      }
      // 若选中侧面相对相机偏航较大，末段平滑旋正朝向相机，保证数字一眼清晰可读
      const winNormal = rotateVecByQuat(faces[winFaceIndex]!.normal, snappedQuat);
      if (dot(winNormal, CAMERA_DIR) < 0.56) {
        const flatAngle = Math.atan2(winNormal[0], winNormal[2]);
        snappedQuat = quatMultiply(quatFromAxisAngle([0, 1, 0], -flatAngle * 0.65), snappedQuat);
      }
    } else {
      let topDot = -2;
      for (let i = 0; i < faces.length; i++) {
        const d = dot(rotateVecByQuat(faces[i]!.normal, last.quat), [0, 1, 0]);
        if (d > topDot) {
          topDot = d;
          winFaceIndex = i;
        }
      }
      flatScore = topDot;
      const topNormalWorld = rotateVecByQuat(faces[winFaceIndex]!.normal, last.quat);
      const fix = quatFromTo(topNormalWorld, [0, 1, 0]);
      snappedQuat = quatMultiply(fix, last.quat);
    }

    if (!inside || flatScore < 0.94) valid = false;

    // 最后 6 帧微弱贴平，消除极小角度残留晃动
    const tailCount = Math.min(6, r.frames.length);
    for (let k = 0; k < tailCount; k++) {
      const idx = r.frames.length - tailCount + k;
      const alpha = (k + 1) / tailCount;
      const f = r.frames[idx]!;
      f.quat = quatSlerp(f.quat, snappedQuat, alpha);
      f.pos = [
        f.pos[0] + (clampedPos[0] - f.pos[0]) * alpha,
        f.pos[1] + (clampedPos[1] - f.pos[1]) * alpha,
        f.pos[2] + (clampedPos[2] - f.pos[2]) * alpha,
      ];
    }

    const labels = mapFaceLabels(
      r.spec.sides,
      r.spec.value,
      r.spec.digit,
      winFaceIndex,
      faces.length,
    );
    const faceUpTwist = uprightTwistForFace(faces[winFaceIndex]!, snappedQuat);

    return {
      frames: r.frames,
      labels,
      winFaceIndex,
      faceUpTwist,
      finalPos: clampedPos,
      finalQuat: snappedQuat,
    };
  });

  // 额外检查多颗骰子停稳后中心间距，避免极端情况重叠遮挡
  if (valid && simulatedDice.length > 1) {
    for (let i = 0; i < simulatedDice.length; i++) {
      for (let j = i + 1; j < simulatedDice.length; j++) {
        const a = simulatedDice[i]!.finalPos;
        const b = simulatedDice[j]!.finalPos;
        if (Math.hypot(a[0] - b[0], a[2] - b[2]) < 1.1) {
          valid = false;
          break;
        }
      }
      if (!valid) break;
    }
  }

  const firstSpawn = runners[0]?.spawnPos;
  const releaseOrigin: Vec3 = firstSpawn
    ? [firstSpawn.x, firstSpawn.y, firstSpawn.z]
    : [entrySide * (tray.halfX + 4.5), 5, 0];

  const totalFrames = simulatedDice[0]?.frames.length ?? 1;
  return {
    valid,
    sim: {
      fps: RECORD_FPS,
      duration: Math.max(0.1, (totalFrames - 1) / RECORD_FPS),
      dice: simulatedDice,
      impacts: impacts.sort((a, b) => a.time - b.time),
      entrySide,
      releaseTime: releaseDelay,
      releaseOrigin,
    },
  };
}
