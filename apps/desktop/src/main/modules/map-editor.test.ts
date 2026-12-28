import { expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createMap, openMapEdit, saveMapEdit } from "./map-editor";
for (const ext of ["json", "toml"])
  test(ext + " 地图只改指定坐标并拒绝覆盖外部修改", async () => {
    const root = await mkdtemp(join(tmpdir(), "map-edit-"));
    try {
      const path = "maps/test." + ext,
        file = join(root, path);
      const source =
        ext === "json"
          ? '{"name":"测试","width":100,"height":100,"image":"a.png","grid":{"type":"none","unit":"米","pixelsPerUnit":1},"walls":[{"points":[[1,2], [3, 4], [5,6]]}],"doors":[{"id":"门","from":[1,2],"to":[3, 4]}]}'
          : 'name="测试"\nwidth=100\nheight=100\nimage="a.png"\ngrid={type="none",unit="米",pixelsPerUnit=1}\n[[walls]]\npoints=[[1,2], [3, 4], [5,6]] # 墙\n[[doors]]\nid="门"\nfrom=[1,2]\nto=[3, 4] # 门\n';
      await mkdir(join(root, "maps"));
      await writeFile(file, source);
      const { revision } = openMapEdit(root, path);
      saveMapEdit(root, path, revision, [
        { layer: "walls", index: 0, vertex: 1, at: [8, 9] },
        { layer: "doors", index: 0, vertex: 1, at: [8, 9] },
      ]);
      expect(await readFile(file, "utf8")).toBe(source.replaceAll("3, 4", "8, 9"));
      const reopened = openMapEdit(root, path);
      expect(reopened.config.doors[0].to).toEqual([8, 9]);
      await writeFile(file, source + "\n");
      expect(() => saveMapEdit(root, path, reopened.revision, [])).toThrow("外部修改");
      expect(await readFile(file, "utf8")).toBe(source + "\n");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

import { firstBlocked, pointInPolygon, wallSegments } from "@jointarp/module/map-geometry";

import { previewSight } from "../../renderer/src/features/modules/map-inspector-sight";
for (const ext of ["toml", "json"])
  test(ext + " 空地图建两室，切门后独立微调门端点，保存后开门通行并恢复视线", async () => {
    const root = await mkdtemp(join(tmpdir(), "map-room-"));
    try {
      const path = "maps/test." + ext,
        file = join(root, path);
      await mkdir(join(root, "maps"));
      await writeFile(
        file,
        ext === "toml"
          ? 'name="两室"\nwidth=100\nheight=100\nimage="a.png"\ngrid={type="none",unit="米",pixelsPerUnit=1}\n# 保留说明\n'
          : JSON.stringify({
              name: "两室",
              width: 100,
              height: 100,
              image: "a.png",
              grid: { type: "none", unit: "米", pixelsPerUnit: 1 },
            }),
      );
      saveMapEdit(root, path, openMapEdit(root, path).revision, [
        {
          kind: "wall",
          points: [
            [0, 0],
            [100, 0],
            [100, 100],
            [0, 100],
            [0, 0],
          ],
        },
        {
          kind: "wall",
          points: [
            [50, 0],
            [50, 100],
          ],
        },
        { kind: "door", wall: 1, segment: 0, start: 0.4, end: 0.6 },
        { layer: "doors", index: 0, vertex: 0, at: [50, 35] },
      ]);
      const { config, revision } = openMapEdit(root, path);
      const door = config.doors[0];
      expect(door.from).toEqual([50, 35]);
      expect(config.walls[1].points[1]).toEqual([50, 40]);
      expect(config.walls.length).toBe(3);
      const route = [
        [25, 50],
        [75, 50],
      ] as const;
      for (const open of [false, true]) {
        door.open = open;
        const blockers = wallSegments(config);
        if (!open) blockers.push({ a: door.from, b: door.to });
        expect(!!firstBlocked(route, blockers)).toBe(!open);
        expect(pointInPolygon(route[1], previewSight(config, [25, 50]))).toBe(open);
      }
      saveMapEdit(root, path, revision, [
        { kind: "delete", layer: "doors", index: 0 },
        { kind: "delete", layer: "walls", index: 2 },
      ]);
      expect(openMapEdit(root, path).config.doors).toHaveLength(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

for (const ext of ["json", "toml"])
  test(ext + " 设置及移除上级，拒绝保存循环", async () => {
    const root = await mkdtemp(join(tmpdir(), "map-parent-"));
    try {
      const path = "maps/旅馆." + ext;
      const town = "maps/城镇.JSON";
      const config = {
        name: "旅馆",
        width: 100,
        height: 100,
        image: "a.png",
        grid: { type: "none", unit: "米", pixelsPerUnit: 1 },
      };
      await mkdir(join(root, "maps"));
      await writeFile(join(root, town), JSON.stringify(config));
      await writeFile(
        join(root, path),
        ext === "json"
          ? JSON.stringify(config)
          : 'name="旅馆"\nwidth=100\nheight=100\nimage="a.png"\n[grid]\ntype="none"\nunit="米"\npixelsPerUnit=1\n',
      );
      const parent = (file: string, value: string | null) =>
        saveMapEdit(root, file, openMapEdit(root, file).revision, [
          { kind: "parent", parent: value },
        ]);
      parent(path, "城镇");
      expect(openMapEdit(root, path).config.parent).toBe("城镇");
      expect(() => parent(town, "旅馆")).toThrow("循环");
      expect(() => parent(path, "缺失")).toThrow("不存在");
      parent(path, null);
      expect(openMapEdit(root, path).config.parent).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

for (const ext of ["json", "toml"])
  test(ext + " 画布新增起点并配对，重新加载、取消配对和目标缺失", async () => {
    const root = await mkdtemp(join(tmpdir(), "map-links-"));
    try {
      await mkdir(join(root, "maps"));
      const file = "maps/楼上." + ext;
      const base = {
        name: "测试",
        image: "a.png",
        width: 100,
        height: 100,
        grid: { type: "none", pixelsPerUnit: 1, unit: "米" },
      };
      const target = "maps/楼下.json";
      await writeFile(
        join(root, file),
        ext === "toml"
          ? 'name="测试"\nimage="a.png"\nwidth=100\nheight=100\n[grid]\ntype="none"\npixelsPerUnit=1\nunit="米"\n'
          : JSON.stringify(base),
      );
      await writeFile(
        join(root, target),
        JSON.stringify({ ...base, starts: [{ id: "楼梯", name: "楼梯", at: [10, 20] }] }),
      );
      const link = { from: "东楼梯", map: "楼下", to: "楼梯", oneWay: false };
      saveMapEdit(root, file, openMapEdit(root, file).revision, [
        { kind: "start", start: { id: "东楼梯", name: "东楼梯", at: [30, 40] } },
        { kind: "connect", link },
      ]);
      const saved = openMapEdit(root, file);
      expect(saved.config.connections).toEqual([link]);
      expect(() =>
        saveMapEdit(root, file, saved.revision, [
          { kind: "connect", link: { ...link, to: "不存在" } },
        ]),
      ).toThrow("目标地图或起点");
      expect(openMapEdit(root, file).revision).toBe(saved.revision);
      saveMapEdit(root, file, saved.revision, [{ kind: "disconnect", index: 0 }]);
      expect(openMapEdit(root, file).config.connections).toEqual([]);
      expect(openMapEdit(root, file).config.starts[0].at).toEqual([30, 40]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

test("保存概览地图时校验关联场景存在且为 scene 且不指向自身", async () => {
  const root = await mkdtemp(join(tmpdir(), "map-overview-save-"));
  try {
    await mkdir(join(root, "maps"));
    const base = {
      name: "概览",
      image: "a.png",
      width: 100,
      height: 100,
      grid: { type: "none", pixelsPerUnit: 1, unit: "米" },
    };
    const write = async (file: string, config: unknown) =>
      writeFile(join(root, file), JSON.stringify(config));
    await write("maps/场景.json", { ...base, name: "场景", type: "scene" });
    await write("maps/另一概览.json", { ...base, name: "另一概览", type: "overview" });

    const overview = "maps/概览.json";
    await write(overview, {
      ...base,
      type: "overview",
      locations: [{ id: "tavern", name: "酒馆", at: [10, 20], scene: "场景" }],
    });
    saveMapEdit(root, overview, openMapEdit(root, overview).revision, [
      { kind: "parent", parent: null },
    ]);

    for (const [scene, pattern] of [
      ["不存在", "不存在"],
      ["另一概览", "不是场景地图"],
      ["概览", "不能指向自身"],
    ] as const) {
      await write(overview, {
        ...base,
        type: "overview",
        locations: [{ id: "tavern", name: "酒馆", at: [10, 20], scene }],
      });
      expect(() => saveMapEdit(root, overview, openMapEdit(root, overview).revision, [])).toThrow(
        pattern,
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

for (const ext of ["json", "toml"] as const)
  test(ext + " 概览地点增改删与坐标拖动（含 document、visibleField、scene）", async () => {
    const root = await mkdtemp(join(tmpdir(), "map-locations-"));
    try {
      await mkdir(join(root, "maps"));
      await writeFile(
        join(root, "maps/tavern.json"),
        JSON.stringify({
          name: "酒馆",
          type: "scene",
          image: "a.png",
          width: 200,
          height: 200,
          grid: { type: "none", pixelsPerUnit: 1, unit: "米" },
        }),
      );
      const path = `maps/world.${ext}`;
      await writeFile(
        join(root, path),
        ext === "toml"
          ? 'name = "世界"\ntype = "overview"\nimage = "w.png"\nwidth = 400\nheight = 300\n# 保留说明\n[grid]\ntype = "none"\npixelsPerUnit = 1\nunit = "公里"\n'
          : JSON.stringify({
              name: "世界",
              type: "overview",
              image: "w.png",
              width: 400,
              height: 300,
              grid: { type: "none", pixelsPerUnit: 1, unit: "公里" },
            }),
      );

      saveMapEdit(root, path, openMapEdit(root, path).revision, [
        { kind: "location", location: { id: "inn", name: "老橡树酒馆", at: [100, 120] } },
        { layer: "locations", index: 0, vertex: 0, at: [150, 160] },
        {
          kind: "updateLocation",
          index: 0,
          location: {
            id: "inn",
            name: "老橡树酒馆",
            at: [150, 160],
            document: "places/inn",
            visibleField: "found",
            scene: "tavern",
          },
        },
      ]);
      const saved = openMapEdit(root, path);
      expect(saved.config.locations).toEqual([
        {
          id: "inn",
          name: "老橡树酒馆",
          at: [150, 160],
          document: "places/inn",
          visibleField: "found",
          scene: "tavern",
        },
      ]);

      // 清除关联文档和 visibleField
      saveMapEdit(root, path, saved.revision, [
        {
          kind: "updateLocation",
          index: 0,
          location: { id: "inn", name: "酒馆", at: [150, 160] },
        },
      ]);
      const updated = openMapEdit(root, path);
      expect(updated.config.locations[0]).toEqual({ id: "inn", name: "酒馆", at: [150, 160] });

      // 删除地点
      saveMapEdit(root, path, updated.revision, [{ kind: "delete", layer: "locations", index: 0 }]);
      expect(openMapEdit(root, path).config.locations).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

for (const ext of ["json", "toml"] as const)
  test(ext + " 场景区域增改删、顶点拖动与备注序列化", async () => {
    const root = await mkdtemp(join(tmpdir(), "map-regions-"));
    try {
      await mkdir(join(root, "maps"));
      const path = `maps/hall.${ext}`;
      await writeFile(
        join(root, path),
        ext === "toml"
          ? 'name = "大厅"\ntype = "scene"\nimage = "h.png"\nwidth = 300\nheight = 200\n[grid]\ntype = "none"\npixelsPerUnit = 1\nunit = "米"\n'
          : JSON.stringify({
              name: "大厅",
              type: "scene",
              image: "h.png",
              width: 300,
              height: 200,
              grid: { type: "none", pixelsPerUnit: 1, unit: "米" },
            }),
      );

      saveMapEdit(root, path, openMapEdit(root, path).revision, [
        {
          kind: "region",
          region: {
            id: "r1",
            name: "前厅",
            points: [
              [10, 10],
              [100, 10],
              [100, 80],
            ],
            secret: false,
            note: '含引号"和\n换行',
          },
        },
        { layer: "regions", index: 0, vertex: 2, at: [120, 90] },
        {
          kind: "updateRegion",
          index: 0,
          region: {
            id: "foyer",
            name: "入口前厅",
            points: [
              [10, 10],
              [100, 10],
              [120, 90],
            ],
            secret: true,
            note: "幕后说明",
          },
        },
      ]);
      const saved = openMapEdit(root, path);
      expect(saved.config.regions).toEqual([
        {
          id: "foyer",
          name: "入口前厅",
          points: [
            [10, 10],
            [100, 10],
            [120, 90],
          ],
          secret: true,
          note: "幕后说明",
        },
      ]);

      saveMapEdit(root, path, saved.revision, [{ kind: "delete", layer: "regions", index: 0 }]);
      expect(openMapEdit(root, path).config.regions).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

test("TOML 交错区域表与基础元数据修改安全序列化", async () => {
  const root = await mkdtemp(join(tmpdir(), "map-toml-complex-"));
  try {
    await mkdir(join(root, "maps"));
    const path = "maps/complex.toml";
    await writeFile(
      join(root, path),
      [
        'name = "复杂厅"',
        'type = "scene"',
        'image = "c.png"',
        "width = 200",
        "height = 200",
        "[grid]",
        'type = "none"',
        "pixelsPerUnit = 2",
        'unit = "米"',
        "[[regions]]",
        'id = "a"',
        "points = [[0, 0], [10, 0], [10, 10]]",
        "[[walls]]",
        "points = [[0, 0], [50, 0]]",
        "[[regions]]",
        'id = "b"',
        "points = [[20, 20], [40, 20], [40, 40]]",
      ].join("\n"),
    );

    saveMapEdit(root, path, openMapEdit(root, path).revision, [
      { kind: "delete", layer: "regions", index: 0 },
      {
        kind: "meta",
        name: "新大厅",
        description: "已切换到方格",
        grid: {
          type: "square",
          size: 40,
          distance: 1.5,
          unit: "米",
          diagonal: "alternate",
          offset: [4, 6],
        },
      },
    ]);
    const saved = openMapEdit(root, path);
    expect(saved.config.name).toBe("新大厅");
    expect(saved.config.description).toBe("已切换到方格");
    expect(saved.config.grid).toEqual({
      type: "square",
      size: 40,
      distance: 1.5,
      unit: "米",
      diagonal: "alternate",
      offset: [4, 6],
    });
    expect(saved.config.regions.map((item) => item.id)).toEqual(["b"]);
    expect(saved.config.walls).toHaveLength(1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("referencedMap 引用不存在的嵌套子目录时返回友好中文错误而非 ENOENT", async () => {
  const root = await mkdtemp(join(tmpdir(), "map-missing-nested-"));
  try {
    await mkdir(join(root, "maps"));
    const overview = "maps/world.toml";
    await writeFile(
      join(root, overview),
      'name = "世界"\ntype = "overview"\nimage = "w.png"\nwidth = 100\nheight = 100\n[grid]\ntype = "none"\npixelsPerUnit = 1\nunit = "米"\n',
    );
    const rev = openMapEdit(root, overview).revision;
    expect(() =>
      saveMapEdit(root, overview, rev, [{ kind: "parent", parent: "missing/sub" }]),
    ).toThrow("引用地图不存在：missing/sub");
    expect(() =>
      saveMapEdit(root, overview, rev, [
        {
          kind: "location",
          location: { id: "loc", name: "未知地", at: [10, 10], scene: "missing/sub" },
        },
      ]),
    ).toThrow("引用地图不存在：missing/sub");
    expect(() =>
      saveMapEdit(root, overview, rev, [
        { kind: "start", start: { id: "s1", name: "入口", at: [10, 10] } },
        {
          kind: "connect",
          link: { from: "s1", map: "missing/sub", to: "s2", oneWay: false },
        },
      ]),
    ).toThrow("引用地图不存在：missing/sub");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("createMap 新建地图并拒绝覆盖已存在文件或同名异格式", async () => {
  const root = await mkdtemp(join(tmpdir(), "map-create-"));
  try {
    const baseConfig = {
      name: "酒馆一层",
      type: "scene" as const,
      image: "assets/tavern.png",
      width: 800,
      height: 600,
      grid: { type: "none" as const, pixelsPerUnit: 50, unit: "米" },
    };
    const created = createMap(root, "maps/sub/tavern.toml", baseConfig);
    expect(created.id).toBe("sub/tavern");
    expect(openMapEdit(root, "maps/sub/tavern.toml").config.name).toBe("酒馆一层");

    const original = await readFile(join(root, "maps/sub/tavern.toml"), "utf8");
    expect(() => createMap(root, "maps/sub/tavern.toml", { ...baseConfig, name: "覆盖" })).toThrow(
      "已存在",
    );
    expect(() => createMap(root, "maps/sub/tavern.json", baseConfig)).toThrow("同名地图文件");
    expect(await readFile(join(root, "maps/sub/tavern.toml"), "utf8")).toBe(original);

    expect(() => createMap(root, "maps/../evil.toml", baseConfig)).toThrow("无效地图路径");
    expect(() =>
      createMap(root, "maps/bad-img.json", { ...baseConfig, image: "../outside.png" }),
    ).toThrow("模组目录内");
    expect(() =>
      createMap(root, "maps/bad-ext.json", { ...baseConfig, image: "notes/readme.txt" }),
    ).toThrow("支持的图片格式");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("默认开局起点全模组唯一性校验", async () => {
  const root = await mkdtemp(join(tmpdir(), "map-default-start-"));
  try {
    await mkdir(join(root, "maps"));
    const base = {
      name: "图",
      type: "scene" as const,
      image: "a.png",
      width: 100,
      height: 100,
      grid: { type: "none" as const, pixelsPerUnit: 1, unit: "米" },
    };
    createMap(root, "maps/a.json", {
      ...base,
      name: "图A",
      starts: [{ id: "s1", name: "起点A", at: [10, 10], default: true }],
    });
    createMap(root, "maps/b.json", {
      ...base,
      name: "图B",
      starts: [{ id: "s2", name: "起点B", at: [20, 20] }],
    });
    expect(() =>
      saveMapEdit(root, "maps/b.json", openMapEdit(root, "maps/b.json").revision, [
        {
          kind: "updateStart",
          index: 0,
          start: { id: "s2", name: "起点B", at: [20, 20], default: true },
        },
      ]),
    ).toThrow("只能有一个默认开局起点");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
