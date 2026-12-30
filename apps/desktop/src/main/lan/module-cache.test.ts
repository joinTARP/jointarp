import { test } from "bun:test";
import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { chmod, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createSession,
  readRoomState,
  setSessionStatus,
} from "@jointarp/core/node/sessions/session-store";
import { writeTestFile } from "@jointarp/module/testing/files";

import { loadLocalSessionModuleResources } from "../sessions/local-room-resources";
import {
  ModuleCache,
  ModulePublisher,
  type ModuleManifest,
  type ModuleSyncProgress,
} from "./module-cache";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "tarp-module-cache-"));
  const source = join(root, "source"),
    sessions = join(root, "sessions");
  await writeTestFile(
    join(source, "module.json"),
    JSON.stringify({ name: "缓存测试", description: "完整模组", hostPrompt: "HOST_PROMPT_SECRET" }),
  );
  await writeTestFile(join(source, ".types", "规则.fields.json"), "{}");
  await writeTestFile(join(source, "规则", "开始.md"), "公开规则文字");
  await writeTestFile(
    join(source, ".types", "主持.fields.json"),
    JSON.stringify({
      displayWhen: " false ",
      fields: { body: { type: "text", visibility: "gm" } },
    }),
  );
  await writeTestFile(join(source, "主持", "幕后.md"), "HOST_DOCUMENT_SECRET");
  await writeTestFile(join(source, "hidden.txt"), "模组内的其他文件不下发");
  await writeTestFile(
    join(source, "banner.svg"),
    `<svg xmlns="http://www.w3.org/2000/svg">${"<rect/>".repeat(3000)}</svg>`,
  );
  await writeTestFile(join(source, "cover.webp"), "已经压缩的图片测试内容");
  const room = await createSession(sessions, source, "房间");
  await writeTestFile(join(sessions, room.id, "host-private.txt"), "房主私有数据不应传输");
  const module = join(sessions, room.id, "module");
  const publisher = new ModulePublisher(
    module,
    () => loadLocalSessionModuleResources(sessions, room.id),
    async () => (await readRoomState(sessions, room.id)).state.room,
  );
  const requests: { path: string; status: number }[] = [];
  let bodyBytes = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const response = await publisher.handle(url.pathname + url.search, {
        etag: request.headers.get("If-None-Match") ?? undefined,
        gzip: /\bgzip\b/.test(request.headers.get("Accept-Encoding") ?? ""),
      });
      bodyBytes += (await response.clone().arrayBuffer()).byteLength;
      requests.push({ path: new URL(request.url).pathname, status: response.status });
      return response;
    },
  });
  const cacheRoot = join(root, "cache");
  const cache = new ModuleCache(cacheRoot);
  const request = (path: string, headers?: Record<string, string>) =>
    fetch(`http://127.0.0.1:${server.port}${path}`, {
      headers: { "Accept-Encoding": "gzip", ...headers },
      signal: AbortSignal.timeout(5000),
    });
  const manifest = async () =>
    JSON.parse(
      await readFile(join(cacheRoot, "rooms", `${room.id}.json`), "utf8"),
    ) as ModuleManifest;
  return {
    root,
    bodyBytes: () => bodyBytes,
    module,
    source,
    sessions,
    room,
    publisher,
    requests,
    cacheRoot,
    cache,
    request,
    manifest,
    async close() {
      await server.stop(true);
      await rm(root, { recursive: true, force: true });
    },
  };
}

test("只发布图片与访客资源：原文件与主持资料不进清单和缓存，重启命中、差量、跨房复用", async () => {
  const f = await fixture();
  try {
    const resources = await f.cache.sync(f.room.id, f.request);
    const initial = await f.manifest();
    const firstBytes = f.bodyBytes();
    assert(firstBytes > 0);
    // module.json（含 hostPrompt）、类型、文档与其他文件都不下发，访客缓存只有图片和访客资源。
    assert.deepEqual(initial.files.map((file) => file.path).sort(), ["banner.svg", "cover.webp"]);
    assert.deepEqual(
      new Set(await readdir(join(f.cacheRoot, "blobs"))),
      new Set([initial.resources.hash, ...initial.files.map((file) => file.hash)]),
    );
    for (const file of initial.files)
      assert.deepEqual(
        await readFile(join(f.cacheRoot, "blobs", file.hash)),
        await readFile(join(f.module, file.path)),
      );
    const cachedResources = await readFile(
      join(f.cacheRoot, "blobs", initial.resources.hash),
      "utf8",
    );
    assert(!cachedResources.includes("HOST_DOCUMENT_SECRET"));
    assert(!cachedResources.includes("HOST_PROMPT_SECRET"));
    assert(cachedResources.includes("公开规则文字"));
    const documents = Object.values(resources.baseline.entities).map((item) => item.document.path);
    assert(documents.some((path) => path.startsWith("规则/")));
    assert(!documents.some((path) => path.startsWith("主持/")));
    assert.deepEqual(resources.documentTypes.find((type) => type.id === "主持")?.fields, []);
    const full = await loadLocalSessionModuleResources(f.sessions, f.room.id);
    assert.notEqual(resources.baseline.version, full.baseline.version, "访客基线独立计版本");
    const moduleFile = new Bun.CryptoHasher("sha256")
      .update(await readFile(join(f.module, "module.json")))
      .digest("hex");
    assert.equal(
      (await f.publisher.handle(`/module/blob/${moduleFile}?version=${initial.version}`)).status,
      404,
      "清单外的模组原文件不能按哈希下载",
    );

    const svg = initial.files.find((file) => file.path === "banner.svg")!;
    const tag = initial.version;
    const compressed = await f.publisher.handle(`/module/blob/${svg.hash}?version=${tag}`, {
      gzip: true,
    });
    assert.equal(compressed.headers.get("Content-Encoding"), "gzip");
    const zipped = new Uint8Array(await compressed.arrayBuffer());
    assert(zipped.length < svg.size / 4);
    assert.deepEqual(Buffer.from(Bun.gunzipSync(zipped)), await readFile(join(f.module, svg.path)));
    const picture = initial.files.find((file) => file.path === "cover.webp")!;
    const imageResponse = await f.publisher.handle(`/module/blob/${picture.hash}?version=${tag}`, {
      gzip: true,
    });
    assert.equal(imageResponse.headers.get("Content-Encoding"), null);

    assert.deepEqual(
      await f.cache.imageCandidate(f.room.id, new URL("http://local/?path=&image=cover.webp")),
      { hash: picture.hash, file: join(f.cacheRoot, "blobs", picture.hash) },
    );
    f.requests.length = 0;
    const restored = new ModuleCache(f.cacheRoot);
    await restored.sync(f.room.id, f.request);
    assert.deepEqual(f.requests, [{ path: "/module/manifest", status: 304 }]);
    assert.equal(f.bodyBytes(), firstBytes, "重连不传响应正文（仍有 HTTP 头）");
    await setSessionStatus(f.sessions, f.room.id, "ended");
    f.requests.length = 0;
    assert.equal((await restored.sync(f.room.id, f.request)).room.status, "ended");
    assert.deepEqual(f.requests, [{ path: "/module/manifest", status: 200 }]);
    await setSessionStatus(f.sessions, f.room.id, "active");
    await chmod(join(f.module, "banner.svg"), 0o600);
    await writeFile(join(f.module, "banner.svg"), "<svg/>");
    await writeFile(join(f.module, "new.png"), "新增图片");
    await rm(join(f.module, "cover.webp"));
    f.requests.length = 0;
    await restored.sync(f.room.id, f.request);
    const changed = await f.manifest();
    assert.notEqual(changed.version, initial.version);
    assert(!changed.files.some((file) => file.path === "cover.webp"));
    const missing = new Set(
      [...changed.files, changed.resources]
        .filter(
          (file) => ![...initial.files, initial.resources].some((old) => old.hash === file.hash),
        )
        .map((file) => `/module/blob/${file.hash}`),
    );
    assert.deepEqual(
      new Set(
        f.requests
          .filter((request) => request.path.includes("/blob/"))
          .map((request) => request.path),
      ),
      missing,
    );
    // 只改非图片文件时清单文件集合不变，访客资源仍随模组更新。
    // 冻结模组把 Markdown 文档保存为 JSON。
    await chmod(join(f.module, "规则", "开始.json"), 0o600);
    await writeFile(
      join(f.module, "规则", "开始.json"),
      JSON.stringify({ body: "更新后的公开规则" }),
    );
    const updated = await restored.sync(f.room.id, f.request);
    assert.notEqual((await f.manifest()).resources.hash, changed.resources.hash);
    assert.notEqual(updated.baseline.version, resources.baseline.version);
    const second = await createSession(f.sessions, f.source, "第二个房间");
    const publisher = new ModulePublisher(
      join(f.sessions, second.id, "module"),
      () => loadLocalSessionModuleResources(f.sessions, second.id),
      async () => (await readRoomState(f.sessions, second.id)).state.room,
    );
    const transferred: string[] = [];
    await restored.sync(second.id, async (path, headers) => {
      transferred.push(path);
      return publisher.handle(path, { etag: headers?.["If-None-Match"] });
    });
    assert.equal(
      transferred.filter((path) => path.includes("/blob/")).length,
      0,
      "同模组不同房间复用全部静态资料，只传清单",
    );
  } finally {
    await f.close();
  }
});

test("缓存损坏会重下，下载被篡改或中断不发布半份清单，恢复后复用已验证文件", async () => {
  const f = await fixture();
  try {
    await f.cache.sync(f.room.id, f.request);
    const before = await f.manifest();
    const corrupt = before.files[0]!;
    await writeFile(join(f.cacheRoot, "blobs", corrupt.hash), "损坏");
    f.requests.length = 0;
    await f.cache.sync(f.room.id, f.request);
    assert.equal(f.requests.filter((request) => request.path.includes("/blob/")).length, 1);
    const pointer = await readFile(join(f.cacheRoot, "rooms", `${f.room.id}.json`), "utf8");
    await writeFile(join(f.module, "a-new.png"), "第一个新增文件");
    await writeFile(join(f.module, "b-new.png"), "第二个新增文件");
    const firstDone = Promise.withResolvers<void>();
    let downloads = 0;
    await assert.rejects(
      f.cache.sync(
        f.room.id,
        async (path, headers) => {
          if (path.includes("/blob/") && ++downloads === 2) {
            await firstDone.promise;
            return new Response("伪造内容");
          }
          return f.request(path, headers);
        },
        undefined,
        (progress) => {
          if (progress.completed === progress.total - 1) firstDone.resolve();
        },
      ),
      /校验失败/,
    );
    assert.equal(await readFile(join(f.cacheRoot, "rooms", `${f.room.id}.json`), "utf8"), pointer);
    assert(!(await readdir(join(f.cacheRoot, "blobs"))).some((path) => path.endsWith(".tmp")));
    f.requests.length = 0;
    await new ModuleCache(f.cacheRoot).sync(f.room.id, f.request);
    assert.equal(
      f.requests.filter((request) => request.path.includes("/blob/")).length,
      1,
      "只补齐第二个新文件，静态资料不受附件变化影响",
    );
    const published = await readFile(join(f.cacheRoot, "rooms", `${f.room.id}.json`), "utf8");
    await writeFile(join(f.module, "cancelled.png"), "取消传输");
    const controller = new AbortController();
    await assert.rejects(
      f.cache.sync(
        f.room.id,
        async (path, headers) => {
          const response = await f.request(path, headers);
          if (path.includes("/blob/")) controller.abort();
          return response;
        },
        controller.signal,
      ),
    );
    assert.equal(
      await readFile(join(f.cacheRoot, "rooms", `${f.room.id}.json`), "utf8"),
      published,
    );
  } finally {
    await f.close();
  }
});

test("清单校验与发布边界：拒绝跨房、越界、伪造版本、符号链接和超过声明大小的数据", async () => {
  const f = await fixture();
  try {
    await f.cache.sync(f.room.id, f.request);
    const manifest = await f.manifest();
    for (const altered of [
      { ...manifest, roomId: randomUUID() },
      { ...manifest, version: "0".repeat(64) },
      { ...manifest, files: [{ ...manifest.files[0], path: "../../secret" }] },
    ])
      await assert.rejects(f.cache.sync(f.room.id, async () => Response.json(altered)));
    const blob = manifest.files[0]!;
    await rm(join(f.cacheRoot, "blobs", blob.hash));
    await assert.rejects(
      f.cache.sync(f.room.id, async (path, headers) =>
        path.includes("/blob/")
          ? new Response(new Uint8Array(blob.size + 1))
          : f.request(path, headers),
      ),
      /超过清单大小/,
    );
    assert(!(await readdir(join(f.cacheRoot, "blobs"))).some((path) => path.endsWith(".tmp")));
    await writeFile(join(f.root, "outside.txt"), "外部秘密");
    await symlink(join(f.root, "outside.txt"), join(f.module, "escape.txt"));
    await assert.rejects(f.publisher.handle("/module/manifest"), /符号链接|不允许|无效/);
  } finally {
    await f.close();
  }
});

test("房间信息刷新不打断进行中的下载，模组版本变化仍拒绝旧请求", async () => {
  const f = await fixture();
  try {
    let refreshed = false;
    await f.cache.sync(f.room.id, async (path, headers) => {
      if (!refreshed && path.includes("/blob/")) {
        refreshed = true;
        await setSessionStatus(f.sessions, f.room.id, "ended");
        await f.request("/module/manifest");
      }
      return f.request(path, headers);
    });
    assert(refreshed);
    assert.equal((await f.cache.sync(f.room.id, f.request)).room.status, "ended");
    const before = await f.manifest();
    const picture = before.files.find((file) => file.path === "cover.webp")!;
    const source = new URL("http://local/?path=&image=cover.webp");
    assert.equal((await f.cache.imageCandidate(f.room.id, source))?.hash, picture.hash);
    await chmod(join(f.module, "cover.webp"), 0o600);
    await writeFile(join(f.module, "cover.webp"), "新图片");
    await f.cache.sync(f.room.id, f.request);
    const updated = await f.cache.imageCandidate(f.room.id, source);
    assert(updated);
    assert.notEqual(updated.hash, picture.hash);
    assert.equal(await readFile(updated.file, "utf8"), "新图片");
    const stale = await f.request(`/module/blob/${picture.hash}?version=${before.version}`);
    assert.equal(stale.status, 409);
    await rm(join(f.module, "cover.webp"));
    await f.cache.sync(f.room.id, f.request);
    assert.equal(await f.cache.imageCandidate(f.room.id, source), undefined);
    await rm(join(f.cacheRoot, "rooms", `${f.room.id}.json`));
    assert.equal(await f.cache.imageCandidate(f.room.id, source), undefined);
  } finally {
    await f.close();
  }
});

test("并发下载有界、相同哈希去重且进度回调准确", async () => {
  const f = await fixture();
  try {
    for (let i = 1; i <= 5; i++)
      await writeFile(join(f.module, `parallel-${i}.png`), `并发文件内容-${i}`);
    await writeFile(join(f.module, "dup-1.png"), "完全相同的重复文件内容");
    await writeFile(join(f.module, "dup-2.png"), "完全相同的重复文件内容");

    let inFlight = 0;
    let maxInFlight = 0;
    const blobRequests: string[] = [];
    const progressEvents: ModuleSyncProgress[] = [];

    await f.cache.sync(
      f.room.id,
      async (path, headers) => {
        if (path.includes("/blob/")) {
          blobRequests.push(path);
          inFlight++;
          maxInFlight = Math.max(maxInFlight, inFlight);
          try {
            await Bun.sleep(15);
            return await f.request(path, headers);
          } finally {
            inFlight--;
          }
        }
        return f.request(path, headers);
      },
      undefined,
      (progress) => {
        progressEvents.push(progress);
      },
    );

    const manifest = await f.manifest();
    const dup1 = manifest.files.find((file) => file.path === "dup-1.png")!;
    const dup2 = manifest.files.find((file) => file.path === "dup-2.png")!;
    assert.equal(dup1.hash, dup2.hash);

    const unique = new Map<string, number>();
    for (const item of [...manifest.files, manifest.resources]) unique.set(item.hash, item.size);
    const expectedTotal = unique.size;
    const expectedBytes = [...unique.values()].reduce((sum, size) => sum + size, 0);

    assert(maxInFlight > 1, `期望发生并发下载，实际最大并发 ${maxInFlight}`);
    assert(maxInFlight <= 3, `期望并发不超过 3，实际最大并发 ${maxInFlight}`);
    assert.equal(new Set(blobRequests).size, blobRequests.length, "相同哈希的 blob 只应下载一次");
    assert.equal(
      blobRequests.filter((path) => path.includes(dup1.hash)).length,
      1,
      "重复内容文件只下载校验一次",
    );
    assert.equal(progressEvents.length, expectedTotal);
    for (let i = 0; i < progressEvents.length; i++) {
      const event = progressEvents[i]!;
      assert.equal(event.completed, i + 1);
      assert.equal(event.total, expectedTotal);
      assert.equal(event.totalBytes, expectedBytes);
      if (i > 0) assert(event.bytes >= progressEvents[i - 1]!.bytes);
    }
    assert.deepEqual(progressEvents.at(-1), {
      completed: expectedTotal,
      total: expectedTotal,
      bytes: expectedBytes,
      totalBytes: expectedBytes,
    });
  } finally {
    await f.close();
  }
});

test("同步中途遇到 409 版本漂移自动重试一次成功，持续 409 不死循环", async () => {
  const f = await fixture();
  try {
    let mutated = false;
    await f.cache.sync(f.room.id, async (path, headers) => {
      if (!mutated && path.includes("/blob/")) {
        mutated = true;
        await writeFile(join(f.module, "drifted.png"), "同步中途房主新增的资料");
        // 触发房主刷新快照，使旧版本 blob 请求返回 409。
        await f.request("/module/manifest");
      }
      return f.request(path, headers);
    });

    assert(mutated);
    assert(
      f.requests.some((req) => req.path.includes("/blob/") && req.status === 409),
      "应实际触发过 409 版本冲突",
    );
    const updated = await f.manifest();
    const drifted = updated.files.find((file) => file.path === "drifted.png");
    assert(drifted, "重试后应同步到新版本清单中的文件");
    assert.equal(
      await readFile(join(f.cacheRoot, "blobs", drifted.hash), "utf8"),
      "同步中途房主新增的资料",
    );

    // 持续返回 409 时最多重试一次，防止死循环。
    await rm(join(f.cacheRoot, "blobs", drifted.hash));
    let manifestCalls = 0;
    await assert.rejects(
      f.cache.sync(f.room.id, async (path, headers) => {
        if (path === "/module/manifest") manifestCalls++;
        if (path.includes("/blob/")) return new Response(null, { status: 409 });
        return f.request(path, headers);
      }),
      /版本已更新/,
    );
    assert.equal(manifestCalls, 2, "初始一次 + 最多重试一次");
  } finally {
    await f.close();
  }
});

test("forgetRoom 与 pruneUnused 清理孤儿 blob、保留共享 blob 且与并发同步安全", async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.module, "only-room1.png"), "仅房间一独有的内容");
    await f.cache.sync(f.room.id, f.request);
    const manifest1 = await f.manifest();
    const onlyRoom1 = manifest1.files.find((file) => file.path === "only-room1.png")!;
    const sharedCover = manifest1.files.find((file) => file.path === "cover.webp")!;

    const second = await createSession(f.sessions, f.source, "第二个房间");
    const secondModule = join(f.sessions, second.id, "module");
    await writeFile(join(secondModule, "only-room2.png"), "仅房间二独有的内容");
    const secondPublisher = new ModulePublisher(
      secondModule,
      () => loadLocalSessionModuleResources(f.sessions, second.id),
      async () => (await readRoomState(f.sessions, second.id)).state.room,
    );
    const requestSecond = (path: string, headers?: Record<string, string>) =>
      secondPublisher.handle(path, { etag: headers?.["If-None-Match"] });
    await f.cache.sync(second.id, requestSecond);
    const manifest2 = JSON.parse(
      await readFile(join(f.cacheRoot, "rooms", `${second.id}.json`), "utf8"),
    ) as ModuleManifest;
    const onlyRoom2 = manifest2.files.find((file) => file.path === "only-room2.png")!;

    // 写入孤儿 blob 与进行中的 .tmp 临时文件
    const orphanHash = "a".repeat(64);
    const tempName = `${"b".repeat(64)}.in-progress.tmp`;
    await writeFile(join(f.cacheRoot, "blobs", orphanHash), "孤儿数据");
    await writeFile(join(f.cacheRoot, "blobs", tempName), "临时数据");

    assert.equal(await f.cache.pruneUnused(), 1);
    const afterOrphanPrune = new Set(await readdir(join(f.cacheRoot, "blobs")));
    assert(!afterOrphanPrune.has(orphanHash), "应清理无引用孤儿 blob");
    assert(afterOrphanPrune.has(tempName), "应跳过 .tmp 临时文件");

    // 遗忘房间一：删除房间一独有 blob，但保留房间二仍在引用的共享 blob
    await f.cache.forgetRoom(f.room.id);
    assert(!(await readdir(join(f.cacheRoot, "rooms"))).includes(`${f.room.id}.json`));
    const afterForget1 = new Set(await readdir(join(f.cacheRoot, "blobs")));
    assert(!afterForget1.has(onlyRoom1.hash), "房间一独有 blob 应被清理");
    assert(afterForget1.has(sharedCover.hash), "共享 blob 不得被误删");
    assert(afterForget1.has(onlyRoom2.hash), "房间二独有 blob 不得被误删");
    assert(afterForget1.has(manifest2.resources.hash), "房间二资料 blob 不得被误删");
    assert.equal(
      await f.cache.imageCandidate(f.room.id, new URL("http://local/?path=&image=cover.webp")),
      undefined,
    );

    // 并发安全：在同步写入新 blob 尚未发布清单时调用 pruneUnused，不能误删新 blob
    await writeFile(join(f.module, "concurrent-a.png"), "并发同步新文件 A");
    await writeFile(join(f.module, "concurrent-b.png"), "并发同步新文件 B");
    const firstNewDone = Promise.withResolvers<void>();
    const releaseSecond = Promise.withResolvers<void>();
    let newDownloads = 0;
    const syncing = f.cache.sync(
      f.room.id,
      async (path, headers) => {
        if (path.includes("/blob/") && ++newDownloads === 2) {
          await firstNewDone.promise;
          await releaseSecond.promise;
        }
        return f.request(path, headers);
      },
      undefined,
      (progress) => {
        if (progress.completed === progress.total - 1) firstNewDone.resolve();
      },
    );
    await firstNewDone.promise;
    const removedDuringSync = await f.cache.pruneUnused();
    assert.equal(removedDuringSync, 0, "活跃同步中的新 blob 不应被 pruneUnused 误删");
    releaseSecond.resolve();
    await syncing;

    const syncedAgain = await f.manifest();
    const afterConcurrentSync = new Set(await readdir(join(f.cacheRoot, "blobs")));
    for (const file of syncedAgain.files)
      assert(afterConcurrentSync.has(file.hash), `同步后的文件 ${file.path} 必须存在`);
    assert(afterConcurrentSync.has(syncedAgain.resources.hash));

    // 遗忘所有房间后，仅剩 .tmp 文件
    await f.cache.forgetRoom(f.room.id);
    await f.cache.forgetRoom(second.id);
    assert.deepEqual(await readdir(join(f.cacheRoot, "blobs")), [tempName]);
  } finally {
    await f.close();
  }
});
