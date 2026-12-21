import { it } from "bun:test";
import { strict as assert } from "node:assert";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolveAgyCli, resolveGrokCli } from "./agy-cli";

it("只从显式绝对路径或绝对 PATH 项发现 agy", async () => {
  const root = await mkdtemp(join(tmpdir(), "tarp-agy-cli-"));
  try {
    const cli = join(root, "agy");
    await writeFile(cli, "#!/bin/sh\n");
    await chmod(cli, 0o755);
    assert.equal(resolveAgyCli({ PATH: root }), cli);
    assert.equal(resolveAgyCli({ PATH: `relative:${root}` }), cli);
    assert.equal(resolveAgyCli({ PATH: "relative" }), undefined);
    assert.equal(resolveAgyCli({ AGY_ACP_CLI: cli, PATH: "" }), cli);
    assert.throws(() => resolveAgyCli({ AGY_ACP_CLI: join(root, "missing"), PATH: "" }));
    const grok = join(root, "grok");
    await writeFile(grok, "#!/bin/sh\n");
    await chmod(grok, 0o755);
    assert.equal(resolveGrokCli({ PATH: root }), grok);
    assert.equal(resolveGrokCli({ TARP_GROK_ACP_CLI: grok, PATH: "" }), grok);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
