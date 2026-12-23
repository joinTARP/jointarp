import { describe, it, onTestFinished, spyOn } from "bun:test";
import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  truncate,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

import { createSession } from "@jointarp/core/node/sessions/session-store";
import { loadDocumentTypes } from "@jointarp/module/node/document-types";
import {
  loadModuleDocuments,
  loadModuleLibraryDocuments,
} from "@jointarp/module/node/module-documents";
import { loadModuleMetadata } from "@jointarp/module/node/module-metadata";
import { loadModulePages } from "@jointarp/module/node/module-pages";
import { writeTestFile as writeFile } from "@jointarp/module/testing/files";

import { documentMediaUrl } from "../../shared/document-media";
import { resolveMediaRequestFile } from "../media-path";
import { importLocalModule } from "./import-local-module";
import { importModulePackage } from "./import-package";
import { listModules } from "./list-modules";

async function runGit(directory: string, ...args: string[]) {
  return (
    await promisify(execFile)(
      "git",
      [
        "-c",
        "user.name=测试",
        "-c",
        "user.email=test@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "core.hooksPath=",
        ...args,
      ],
      { cwd: directory },
    )
  ).stdout.trim();
}

async function gitFixture(contentDirectory = "module") {
  const root = await mkdtemp(join(tmpdir(), "tarp-module-test-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const repository = join(root, "测试仓库");
  const directory = join(root, "模组库");
  const module = join(repository, contentDirectory);
  await mkdir(join(module, ".types"), { recursive: true });
  await writeFile(
    join(module, "module.toml"),
    'name = "测试模组"\ndescription = "测试资料"\ncover = "封面.svg"\npages = ["导读.md"]\n',
  );
  await writeFile(join(module, ".types", "地点.fields.json"), '{"fields":{}}');
  await writeFile(join(module, "地点/入口.json"), '{"name":"旧入口"}');
  await writeFile(join(module, "封面.svg"), "<svg xmlns='http://www.w3.org/2000/svg'></svg>");
  await writeFile(join(module, "导读.md"), "# 导读\n测试阅读页。");
  await writeFile(join(repository, "README.md"), "# 仓库说明\n模组内容放在 module/。");
  const git = (...args: string[]) => runGit(repository, ...args);
  await git("init", "--initial-branch=main", "--template=");
  await git("add", ".");
  await git("commit", "-m", "初始模组");
  await writeFile(join(module, "地点/入口.json"), '{"name":"新入口"}');
  await git("add", ".");
  await git("commit", "-m", "更新入口");
  return { root, repository, directory, module, git };
}

describe("列出模组目录", () => {
  it("扫描内容目录，忽略隐藏文件夹，损坏的模组带 error", async () => {
    const root = await mkdtemp(join(tmpdir(), "tarp-modules-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const valid = join(root, "灰港模组");
    await mkdir(join(valid, ".types"), { recursive: true });
    await writeFile(
      join(valid, ".types", "人物.fields.json"),
      JSON.stringify({ name: "人物", fields: {} }),
      "utf8",
    );
    await writeFile(
      join(valid, "module.json"),
      JSON.stringify({ name: "灰港模组", description: "测试模组", cover: "封面.svg" }),
      "utf8",
    );
    await writeFile(join(valid, "封面.svg"), "<svg xmlns='http://www.w3.org/2000/svg'></svg>");
    await mkdir(join(root, ".hidden"), { recursive: true });
    await mkdir(join(root, "空文件夹"), { recursive: true });

    const modules = await listModules(root);
    assert.equal(modules.length, 2);
    assert.equal(modules[0]?.name, "灰港模组");
    assert.equal(modules[0]?.path, valid);
    assert.equal(modules[0]?.error, undefined);
    assert.equal(modules[0]?.cover, "封面.svg");
    assert.equal(
      await resolveMediaRequestFile(documentMediaUrl(`module:${valid}`, "", modules[0]?.cover)!),
      await realpath(join(valid, "封面.svg")),
    );
    assert.equal(modules[1]?.name, "空文件夹");
    assert.match(modules[1]?.error ?? "", /缺少 module/);
  });

  it("直接放入仓库或外层快捷方式只列出 module/，拒绝双层清单和内部链接", async () => {
    const f = await gitFixture();
    await mkdir(f.directory);
    const entry = join(f.directory, "本地仓库");
    await symlink(f.repository, entry, "dir");
    const modules = await listModules(f.directory);
    assert.equal(modules.length, 1);
    assert.equal(modules[0]?.path, join(entry, "module"));
    assert.equal(modules[0]?.error, undefined);
    await writeFile(join(f.repository, "module.json"), '{"name":"外层清单"}');
    assert.match((await listModules(f.directory))[0]?.error ?? "", /目录结构冲突/);
    await rm(join(f.repository, "module.json"));
    await rename(f.module, join(f.root, "外部内容"));
    await symlink(join(f.root, "外部内容"), f.module, "dir");
    assert.match((await listModules(f.directory))[0]?.error ?? "", /符号链接/);
  });

  it("列表只读元数据，类型与文档问题留到打开后处理，公式不在列表执行", async () => {
    const f = await gitFixture();
    const marker = join(f.root, "公式执行记录.log");
    const record = `process.getBuiltinModule('fs').appendFileSync(${JSON.stringify(marker)}, '执行\\n')`;
    await writeFile(
      join(f.module, ".types", "地点.fields.json"),
      JSON.stringify({
        displayWhen: `(${record}, true)`,
        fields: {
          cost: { type: "number", required: true },
          doubled: { type: "number", compute: `(${record}, $self.cost * 2)` },
        },
      }),
    );
    await writeFile(
      join(f.module, ".types", "地点.layout.json"),
      JSON.stringify({
        displayFields: {
          summary: {
            type: "text",
            label: "摘要",
            compute: `(values) => { ${record}; return String(values.doubled); }`,
          },
        },
      }),
    );
    await writeFile(join(f.module, "地点/入口.json"), '{"cost":1}');
    await writeFile(join(f.module, "地点/分组/出口.toml"), "cost = 2");
    await writeFile(join(f.module, "地点/损坏.json"), '{"cost":"错误类型"}');

    const [module] = await listModules(f.root);
    assert.equal(module?.error, undefined);
    assert.equal(module?.name, "测试模组");
    await assert.rejects(readFile(marker), { code: "ENOENT" });

    const types = await loadDocumentTypes(f.module);
    const documents = await loadModuleLibraryDocuments(f.module, types);
    const opened = documents.find((document) => document.path === "地点/入口.json");
    assert.equal(opened?.values?.doubled, 2);
    assert.equal(opened?.displayValues?.summary, "2");
    assert.equal(documents.find((document) => document.path === "地点/损坏.json")?.valid, false);
    const executed = await readFile(marker, "utf8");
    assert.ok(executed.includes("执行"));

    await writeFile(join(f.module, ".types", "地点.fields.json"), "{invalid}");
    await writeFile(join(f.module, "地点/入口.json"), "{invalid}");
    assert.deepEqual(await listModules(f.root), [module]);
    assert.equal(await readFile(marker, "utf8"), executed);
    await assert.rejects(loadDocumentTypes(f.module), /地点.fields.json/);
  });

  it("模组预览采用计算后的图片引用，媒体协议能读取图片，未披露时保持隐藏", async () => {
    const f = await gitFixture();
    await writeFile(
      join(f.module, ".types", "地点.fields.json"),
      JSON.stringify({
        fields: {
          discovered: { type: "boolean" },
          sourceImage: { type: "text", visibility: "gm" },
          image: { type: "text", compute: "$self.discovered ? $self.sourceImage : null" },
        },
      }),
    );
    await writeFile(
      join(f.module, "地点/入口.json"),
      JSON.stringify({ name: "入口", discovered: true, sourceImage: "封面.svg" }),
    );
    const [module] = await listModules(f.root);
    assert.equal(module?.path, f.module);
    const types = await loadDocumentTypes(f.module);
    const [document] = await loadModuleDocuments(f.module, types, { view: "public" });
    assert.equal(document?.image, "封面.svg");
    assert.equal(
      await resolveMediaRequestFile(
        documentMediaUrl(`module:${f.module}`, document!.path, document?.image)!,
      ),
      await realpath(join(f.module, "封面.svg")),
    );
    await writeFile(
      join(f.module, "地点/入口.json"),
      JSON.stringify({ name: "入口", discovered: false, sourceImage: "封面.svg" }),
    );
    const [hidden] = await loadModuleDocuments(f.module, types, { view: "public" });
    assert.equal(hidden?.valid, true);
    assert.equal(hidden?.image, undefined);
    assert.equal(documentMediaUrl(`module:${f.module}`, hidden!.path, hidden?.image), undefined);
  });
});

async function packageFixture(version = "1.2.3", extra: Record<string, string> = {}) {
  const root = await mkdtemp(join(tmpdir(), "tarp-package-test-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, "模组库");
  const archive = join(root, "测试.tarp");
  const tar = new Bun.Archive({
    "manifest.json": JSON.stringify({ formatVersion: 1, id: "author/example", version }),
    "module/module.json": JSON.stringify({
      name: "包模组",
      description: "测试资料",
      version,
      pages: ["导读.md"],
      cover: "封面.svg",
    }),
    "module/.types/地点.fields.json": '{"fields":{}}',
    "module/地点/入口.json": '{"name":"入口"}',
    "module/导读.md": "# 导读",
    "module/封面.svg": "<svg xmlns='http://www.w3.org/2000/svg'></svg>",
    LICENSE: "测试许可",
    ...extra,
  });
  await Bun.write(archive, Bun.zstdCompressSync(await tar.bytes()));
  return { root, directory, archive };
}

describe("从 .tarp 导入模组", () => {
  it("读取内容、阅读页与封面，保留许可证，同版本重复导入保护本地修改", async () => {
    const f = await packageFixture();
    const imports = await Promise.allSettled([
      importModulePackage(f.directory, f.archive),
      importModulePackage(f.directory, f.archive),
    ]);
    assert.equal(imports.filter((result) => result.status === "fulfilled").length, 1);
    const [module] = await listModules(f.directory);
    const path = join(f.directory, "author@example-v1.2.3", "module");
    assert.equal(module?.path, path);
    assert.equal(module?.error, undefined);
    const metadata = await loadModuleMetadata(path);
    const types = await loadDocumentTypes(path);
    assert.equal((await loadModuleDocuments(path, types))[0]?.title, "入口");
    assert.equal((await loadModulePages(path, metadata.pages))[0]?.error, undefined);
    assert.equal(await readFile(join(dirname(path), "LICENSE"), "utf8"), "测试许可");
    assert.equal(
      await resolveMediaRequestFile(documentMediaUrl(`module:${path}`, "", module?.cover)!),
      await realpath(join(path, "封面.svg")),
    );
    const sessions = join(f.root, "冒险");
    const before = await createSession(sessions, path, "更新前");
    const file = join(path, "地点/入口.json");
    await writeFile(file, '{"name":"本地修改"}');
    await assert.rejects(importModulePackage(f.directory, f.archive), /已存在/);
    const update = await packageFixture("1.2.4", { "module/地点/入口.json": '{"name":"更新"}' });
    const installed = await importModulePackage(f.directory, update.archive);
    const after = await createSession(sessions, installed.path, "更新后");
    assert.equal((await listModules(f.directory)).length, 2);
    assert.equal(await readFile(file, "utf8"), '{"name":"本地修改"}');
    const content = async (id: string) =>
      JSON.parse(await readFile(join(sessions, id, "module", "地点/入口.json"), "utf8")).name;
    assert.equal(await content(before.id), "入口");
    assert.equal(await content(after.id), "更新");
  });

  it("拒绝路径冲突、越界路径及不匹配版本，不发布半成品", async () => {
    for (const [extra, error] of [
      [{ "module/封面.SVG": "" }, /冲突路径/],
      [{ "module/../外部.txt": "" }, /无效路径/],
      [
        { "module/module.json": '{"name":"测试","description":"测试资料","version":"1.2.4"}' },
        /版本与包清单不一致/,
      ],
    ] as const) {
      const f = await packageFixture("1.2.3", extra);
      await mkdir(f.directory);
      await assert.rejects(importModulePackage(f.directory, f.archive), error);
      assert.deepEqual(await readdir(f.directory), []);
    }
  });

  it("拒绝 TAR 符号链接和超过限制的压缩文件", async () => {
    const { archive, directory } = await packageFixture();
    // 用纯 ASCII 文件名取得无 PAX 前缀的头，再构造标准符号链接条目。
    const tar = Buffer.from(await new Bun.Archive({ "module/link": "" }).bytes());
    assert.equal(tar[156], 48);
    tar[156] = 50;
    tar.write("../LICENSE", 157);
    tar.fill(32, 148, 156);
    const checksum = tar.subarray(0, 512).reduce((sum, byte) => sum + byte, 0);
    tar.write(checksum.toString(8).padStart(6, "0") + "\0 ", 148);
    await Bun.write(archive, Bun.zstdCompressSync(tar));
    await assert.rejects(importModulePackage(directory, archive), /仅支持普通文件与目录/);
    await truncate(archive, 512 * 1024 ** 2 + 1);
    await assert.rejects(importModulePackage(directory, archive), /不超过 512 MiB/);
  });

  it("校验下载 SHA-256 和包标识，只能跟随 GitHub 发行附件跳转", async () => {
    const f = await packageFixture();
    const bytes = await readFile(f.archive);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const request = { repository: "author/example", version: "1.2.3", sha256 };
    const releaseUrl =
      "https://github.com/author/example/releases/download/v1.2.3/example-v1.2.3.tarp";
    const assetUrl = "https://release-assets.githubusercontent.com/example";
    let redirect = "https://example.invalid/asset";
    const fetch = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async (url: URL | RequestInfo) => {
          if (String(url) === assetUrl) return new Response(bytes);
          assert.match(String(url), /^https:\/\/github\.com\/author\//u);
          return Response.redirect(redirect);
        },
        { preconnect: globalThis.fetch.preconnect },
      ),
    );
    try {
      await assert.rejects(importModulePackage(f.directory, request), /跳转地址无效/);
      assert.equal(fetch.mock.calls.length, 1);
      assert.equal(fetch.mock.calls[0]?.[0], releaseUrl);
      redirect = assetUrl;
      await assert.rejects(
        importModulePackage(f.directory, { ...request, sha256: "a".repeat(64) }),
        /SHA-256/,
      );
      await assert.rejects(
        importModulePackage(f.directory, { ...request, repository: "author/other" }),
        /模组包标识/,
      );
      const imported = await importModulePackage(f.directory, request);
      assert.equal(imported.name, "包模组");
    } finally {
      fetch.mockRestore();
    }
  });
});

describe("从文件夹与 ZIP 导入模组", () => {
  it("内容文件夹和仓库外层只复制模组内容，源仓库保持不变", async () => {
    const f = await gitFixture();
    for (const source of [f.module, f.repository]) {
      const imported = await importLocalModule(f.directory, source, "folder");
      assert.equal(dirname(imported.path), f.directory);
      assert.equal(
        JSON.parse(await readFile(join(imported.path, "地点/入口.json"), "utf8")).name,
        "新入口",
      );
      const files = await readdir(imported.path);
      assert.ok(!files.includes(".git"));
      assert.ok(!files.includes("README.md"));
    }
    const modules = await listModules(f.directory);
    assert.equal(modules.length, 2);
    assert.ok(modules.every((module) => module.error === undefined && module.name === "测试模组"));
    assert.equal(await f.git("status", "--porcelain"), "");
    await writeFile(join(f.repository, "module.json"), '{"name":"外层清单"}');
    await assert.rejects(
      importLocalModule(join(f.root, "冲突导入"), f.repository, "folder"),
      /目录结构冲突/,
    );
    assert.deepEqual(await readdir(join(f.root, "冲突导入")), []);
  });

  it("ZIP 仍识别外层目录和唯一模组，多个候选失败时清理", async () => {
    const f = await gitFixture();
    const archive = join(f.root, "模组.zip");
    await f.git("archive", "--format=zip", `--output=${archive}`, "HEAD");
    const imported = await importLocalModule(f.directory, archive, "zip");
    assert.equal(imported.path, join(f.directory, "模组"));
    assert.equal((await listModules(f.directory))[0]?.path, imported.path);
    assert.ok(!(await readdir(imported.path)).includes(".git"));
    await mkdir(join(f.repository, "其他模组"));
    await writeFile(join(f.repository, "其他模组", "module.json"), '{"name":"其他模组"}');
    await f.git("add", ".");
    await f.git("commit", "-m", "另一个模组");
    const multiple = join(f.root, "多个模组.zip");
    await f.git("archive", "--format=zip", `--output=${multiple}`, "HEAD");
    await assert.rejects(importLocalModule(f.directory, multiple, "zip"), /包含多个模组/);
    assert.deepEqual(await readdir(f.directory), ["模组"]);
  });
});
