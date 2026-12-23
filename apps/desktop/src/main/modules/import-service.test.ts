import { test } from "bun:test";
import { strict as assert } from "node:assert";

import { waitFor } from "@jointarp/module/testing/async";
import { parseModuleImportLink, moduleImportArgument } from "@shared/module-import";

import { windowsProtocolCommand } from "../import-protocol";
import { ModuleImportService } from "./import-service";

const request = { repository: "Author/Repo", version: "1.2.3", sha256: "a".repeat(64) };

test("本地来源选择期间不开始导入，取消后可重选，选定后才进入导入状态", async () => {
  let directoryReads = 0;
  const service = new ModuleImportService(async () => {
    directoryReads++;
    return "/library";
  });
  let select!: (path: string | null) => void;
  let finish!: () => void;
  let imports = 0;
  const run = async (directory: string, path: string) => {
    imports++;
    assert.equal(directory, "/library");
    assert.equal(path, "/tmp/module.zip");
    await new Promise<void>((resolve) => {
      finish = resolve;
    });
    return { path: "/library/module", name: "测试模组" };
  };
  const choose = () => new Promise<string | null>((resolve) => (select = resolve));
  const canceled = service.local("ZIP 文件", choose, run);
  assert.equal(service.get().status, "selecting");
  assert.equal(directoryReads, 0);
  assert.equal(imports, 0);
  assert.throws(() => service.start(request), /稍后重试/);
  await assert.rejects(service.local("文件夹", choose, run), /稍后重试/);
  service.dismiss(service.get().id);
  service.report(new Error("不能打断选择"));
  assert.equal(service.get().status, "selecting");
  select(null);
  assert.equal(await canceled, null);
  assert.equal(service.get().status, "idle");
  assert.equal(directoryReads, 0);
  assert.equal(imports, 0);

  const importing = service.local("ZIP 文件", choose, run);
  select("/tmp/module.zip");
  await waitFor(() => assert.equal(imports, 1));
  assert.equal(service.get().status, "running");
  assert.equal(directoryReads, 1);
  finish();
  assert.deepEqual(await importing, { path: "/library/module", name: "测试模组" });
  assert.equal(service.get().status, "success");
});

test("官网链接只接受 GitHub 仓库、固定版本和 SHA-256", () => {
  const link = `tarp://import?${new URLSearchParams(request)}`;
  assert.deepEqual(parseModuleImportLink(link), request);
  for (const value of [
    "tarp://document/test",
    "https://github.com/a/b",
    link.replace("Author%2FRepo", "..%2Frepo"),
    link.replace("Author%2FRepo", "a%2F%2E%2E"),
    link.replace("Author%2FRepo", "a%2Fb%2Fc"),
    link.replace("Author%2FRepo", "a%2Fb%0A"),
    link.replace("version=1.2.3", "version=main"),
    link.replace(request.sha256, "a".repeat(40)),
    link.replace("import?", "evil@import?"),
    link + "&repository=c/d",
    link + "#fragment",
    link + "&ref=main",
  ])
    assert.throws(() => parseModuleImportLink(value), Error, value);
  assert.equal(moduleImportArgument([link]), link);
  assert.equal(moduleImportArgument(["module", "validate", link]), undefined);
  assert.equal(moduleImportArgument([]), undefined);
  assert.equal(
    windowsProtocolCommand("C:\\用户 文件\\TARP\\launcher.exe"),
    '"C:\\用户 文件\\TARP\\launcher.exe" "%1"',
  );
  assert.throws(() => windowsProtocolCommand('C:\\bad" path\\launcher.exe'));
});

test("官网导入互斥，失败后使用原版本与校验值重试", async () => {
  let complete!: () => void;
  const gate = new Promise<void>((resolve) => {
    complete = resolve;
  });
  let calls = 0;
  const service = new ModuleImportService(
    async () => "/library",
    async (_directory, input) => {
      assert.deepEqual(input, request);
      if (++calls === 1) {
        await gate;
        throw new Error("网络中断");
      }
      return { path: "/library/module", name: "测试冒险" };
    },
  );
  service.start(request);
  assert.throws(() => service.start(request), /稍后重试/);
  assert.equal(service.get().busyNotice, 1);
  complete();
  await waitFor(() => assert.equal(service.get().status, "error"));
  assert.equal(service.get().message, "网络中断");
  service.retry(service.get().id);
  await waitFor(() => assert.equal(service.get().status, "success"));
  service.dismiss(service.get().id);
  assert.equal(service.get().status, "idle");
});
