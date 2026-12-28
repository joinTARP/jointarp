import { onTestFinished, test } from "bun:test";
import { strict as assert } from "node:assert";
import { rm } from "node:fs/promises";
import { join } from "node:path";

import { writeTestFile as writeFile } from "@jointarp/module/testing/files";
import { createTestModule } from "@jointarp/module/testing/test-module";

import { loadDocumentTypes } from "./document-types";
import { loadModuleDocuments } from "./module-documents";
import { loadModuleMaps } from "./module-maps";
import { validateModule } from "./validate-module";

test("maps 目录作为地图配置读取，不被当作游戏文档，配置错误按地图报告", async () => {
  const fixture = await createTestModule();
  onTestFinished(fixture.cleanup);
  const root = fixture.modulePath;
  const [map] = await loadModuleMaps(root);
  assert.equal(map?.id, "测试场景");
  assert.equal(map?.config.grid.type === "square" && map.config.grid.diagonal, "equal");
  assert.deepEqual(
    map?.config.doors.map((door) => [door.id, door.open, door.secret]),
    [
      ["中门", false, false],
      ["暗门", false, true],
    ],
  );
  assert.deepEqual(
    map?.config.regions.map((region) => [region.id, region.secret]),
    [
      ["西室", false],
      ["东室", false],
      ["暗室", true],
    ],
  );
  const documents = await loadModuleDocuments(root, await loadDocumentTypes(root));
  assert.ok(documents.every((document) => !document.path.startsWith("maps/")));
  const valid = await validateModule(root);
  assert.equal(valid.status, "success", JSON.stringify(valid.issues));
  assert.equal(valid.mapCount, 1);

  await writeFile(
    join(root, "maps/坏图.json"),
    JSON.stringify({
      name: "坏图",
      image: "maps/图片/不存在.png",
      width: 100,
      height: 100,
      grid: { type: "none", pixelsPerUnit: 10, unit: "米" },
      tokens: [{ id: "幽灵", document: "人物/不存在", at: [10, 10] }],
    }),
  );
  await writeFile(
    join(root, "maps/越界.json"),
    JSON.stringify({
      name: "越界",
      image: "maps/图片/测试场景.svg",
      width: 100,
      height: 100,
      grid: { type: "none", pixelsPerUnit: 10, unit: "米" },
      walls: [
        {
          points: [
            [0, 0],
            [200, 0],
          ],
        },
      ],
    }),
  );
  const invalid = await validateModule(root);
  const messages = invalid.issues
    .filter((issue) => issue.kind === "map")
    .map((issue) => issue.message);
  assert.ok(messages.some((message) => /人物\/不存在/u.test(message)));
  assert.ok(messages.some((message) => /找不到底图/u.test(message)));
  assert.ok(messages.some((message) => /超出底图范围/u.test(message)));
  await assert.rejects(loadModuleMaps(root), /越界/u);

  await rm(join(root, "maps"), { recursive: true });
  await writeFile(join(root, ".types/maps.fields.json"), JSON.stringify({ fields: {} }));
  await assert.rejects(loadDocumentTypes(root), /保留给地图配置/u);
});

test("父子地图支持多级目录引用，拒绝缺失上级和循环", async () => {
  const fixture = await createTestModule();
  onTestFinished(fixture.cleanup);
  const root = fixture.modulePath;
  const [base] = await loadModuleMaps(root);
  const put = (id: string, parent: string) =>
    writeFile(join(root, "maps", id + ".json"), JSON.stringify({ ...base!.config, parent }));
  await put("城/宅邸", base!.id);
  await put("地下室", "城/宅邸");
  assert.equal((await loadModuleMaps(root)).length, 3);
  await put("城/宅邸", "地下室");
  await assert.rejects(loadModuleMaps(root), /循环/);
  await put("城/宅邸", "失踪");
  await assert.rejects(loadModuleMaps(root), /上级地图不存在/);
});

test("概览地图读取固定地点并校验关联场景", async () => {
  const fixture = await createTestModule();
  onTestFinished(fixture.cleanup);
  const root = fixture.modulePath;
  const [base] = await loadModuleMaps(root);
  await writeFile(
    join(root, "maps/城镇.json"),
    JSON.stringify({
      ...base!.config,
      type: "overview",
      locations: [
        {
          id: "酒馆",
          name: "酒馆",
          at: [150, 250],
          document: "地点/集合点",
          scene: base!.id,
        },
      ],
    }),
  );
  const maps = await loadModuleMaps(root);
  const overview = maps.find((map) => map.id === "城镇");
  assert.equal(overview?.config.type, "overview");
  assert.deepEqual(overview?.config.locations[0], {
    id: "酒馆",
    name: "酒馆",
    at: [150, 250],
    document: "地点/集合点",
    scene: "测试场景",
  });

  await writeFile(
    join(root, "maps/城镇.json"),
    JSON.stringify({
      ...base!.config,
      type: "overview",
      locations: [{ id: "酒馆", name: "酒馆", at: [150, 250], scene: "不存在" }],
    }),
  );
  await assert.rejects(loadModuleMaps(root), /概览地点关联的场景地图不存在/);

  await writeFile(
    join(root, ".types/据点.fields.json"),
    JSON.stringify({
      fields: {
        discovered: { type: "boolean", mutable: true },
        unlocked: { type: "boolean", mutable: true },
        level: { type: "text" },
      },
    }),
  );
  await writeFile(
    join(root, "据点/前哨.json"),
    JSON.stringify({ discovered: false, unlocked: true }),
  );
  await writeFile(
    join(root, "maps/城镇.json"),
    JSON.stringify({
      ...base!.config,
      type: "overview",
      locations: [
        { id: "前哨默认", name: "前哨默认", at: [150, 250], document: "据点/前哨" },
        {
          id: "前哨自定义",
          name: "前哨自定义",
          at: [250, 250],
          document: "据点/前哨",
          visibleField: "unlocked",
        },
      ],
    }),
  );
  const customTypeValid = await validateModule(root);
  assert.equal(customTypeValid.status, "success", JSON.stringify(customTypeValid.issues));
  const customMaps = await loadModuleMaps(root);
  assert.equal(
    customMaps.find((map) => map.id === "城镇")?.config.locations[1]?.visibleField,
    "unlocked",
  );

  await writeFile(
    join(root, "maps/城镇.json"),
    JSON.stringify({
      ...base!.config,
      type: "overview",
      locations: [
        {
          id: "酒馆",
          name: "酒馆",
          at: [150, 250],
          document: "据点/前哨",
          visibleField: "missingFlag",
        },
        {
          id: "岗哨",
          name: "岗哨",
          at: [250, 250],
          document: "据点/前哨",
          visibleField: "level",
        },
      ],
    }),
  );
  const invalidField = await validateModule(root);
  assert.ok(invalidField.issues.some((issue) => /未声明布尔字段 missingFlag/u.test(issue.message)));
  assert.ok(invalidField.issues.some((issue) => /未声明布尔字段 level/u.test(issue.message)));

  await writeFile(
    join(root, "maps/城镇.json"),
    JSON.stringify({
      ...base!.config,
      type: "overview",
      locations: [{ id: "酒馆", name: "酒馆", at: [150, 250], document: "人物/守望者" }],
    }),
  );
  const invalid = await validateModule(root);
  assert.ok(invalid.issues.some((issue) => /未声明布尔字段 discovered/u.test(issue.message)));

  await writeFile(
    join(root, "maps/城镇.json"),
    JSON.stringify({
      ...base!.config,
      type: "overview",
      locations: [{ id: "酒馆", name: "酒馆", at: [150, 250], visibleField: "unlocked" }],
    }),
  );
  await assert.rejects(loadModuleMaps(root), /未关联文档时不能配置 visibleField/u);

  await writeFile(
    join(root, "maps/城镇.json"),
    JSON.stringify({
      ...base!.config,
      type: "overview",
      locations: [{ id: "酒馆", name: "酒馆", at: [150, 250], document: "地点/不存在" }],
    }),
  );
  const missing = await validateModule(root);
  assert.ok(missing.issues.some((issue) => /地点资料不存在/u.test(issue.message)));

  await writeFile(
    join(root, "maps/城镇.json"),
    JSON.stringify({
      ...base!.config,
      type: "overview",
      locations: [{ id: "酒馆", name: "酒馆", at: [150, 250], scene: "城镇" }],
    }),
  );
  await assert.rejects(loadModuleMaps(root), /不能指向自身/u);

  await writeFile(
    join(root, "maps/世界.json"),
    JSON.stringify({
      ...base!.config,
      type: "overview",
      locations: [{ id: "城镇", name: "城镇", at: [150, 250], scene: "城镇" }],
    }),
  );
  await writeFile(
    join(root, "maps/城镇.json"),
    JSON.stringify({
      ...base!.config,
      type: "overview",
      locations: [{ id: "酒馆", name: "酒馆", at: [150, 250] }],
    }),
  );
  await assert.rejects(loadModuleMaps(root), /不是场景地图/u);
  await rm(join(root, "maps/世界.json"));

  await writeFile(
    join(root, "maps/非法场景.json"),
    JSON.stringify({
      ...base!.config,
      type: "scene",
      locations: [{ id: "酒馆", name: "酒馆", at: [150, 250] }],
    }),
  );
  await assert.rejects(loadModuleMaps(root), /场景地图不能配置概览地点/u);
  await rm(join(root, "maps/非法场景.json"));

  await writeFile(
    join(root, ".types/地点.fields.json"),
    JSON.stringify({ fields: { discovered: { type: "text" } } }),
  );
  await writeFile(
    join(root, "maps/城镇.json"),
    JSON.stringify({
      ...base!.config,
      type: "overview",
      locations: [{ id: "酒馆", name: "酒馆", at: [150, 250], document: "地点/集合点" }],
    }),
  );
  const noBoolean = await validateModule(root);
  assert.ok(noBoolean.issues.some((issue) => /未声明布尔字段 discovered/u.test(issue.message)));
});

test("全模组最多允许一个默认开局起点 default: true", async () => {
  const fixture = await createTestModule();
  onTestFinished(fixture.cleanup);
  const root = fixture.modulePath;
  const [base] = await loadModuleMaps(root);
  await writeFile(
    join(root, "maps/二图.json"),
    JSON.stringify({
      ...base!.config,
      name: "二图",
      tokens: [],
      starts: [
        { id: "主入口", name: "主入口", at: [150, 150], default: true },
        { id: "侧门", name: "侧门", at: [250, 250] },
      ],
    }),
  );
  const maps = await loadModuleMaps(root);
  assert.equal(
    maps.find((map) => map.id === "二图")?.config.starts.find((start) => start.id === "主入口")
      ?.default,
    true,
  );

  // 另一张图也标记 default: true 应报错
  await writeFile(
    join(root, "maps/三图.json"),
    JSON.stringify({
      ...base!.config,
      name: "三图",
      tokens: [],
      starts: [{ id: "后门", name: "后门", at: [150, 150], default: true }],
    }),
  );
  await assert.rejects(loadModuleMaps(root), /全模组只能有一个默认开局起点/u);
});
