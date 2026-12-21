import { test } from "bun:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createChallenge, roomIdentity, verifyProof } from "./identity";

test("身份签名不暴露私钥，拒绝跨房间、跨连接与跨玩家重放，重启身份保持一致", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tarp-identity-"));
  try {
    const player = { id: randomUUID(), nickname: "玩家" };
    const challenge = createChallenge(randomUUID());
    const proof = await roomIdentity(directory).prove(player, challenge, "channel-a");
    assert.deepEqual(Object.keys(proof).sort(), ["nonce", "player", "publicKey", "signature"]);
    const key = verifyProof(proof, challenge, "channel-a");
    assert.throws(() => verifyProof(proof, challenge, "channel-b"));
    assert.throws(() => verifyProof(proof, { ...challenge, roomId: randomUUID() }, "channel-a"));
    assert.throws(() => verifyProof(proof, createChallenge(challenge.roomId), "channel-a"));
    assert.throws(() =>
      verifyProof({ ...proof, player: { ...player, id: randomUUID() } }, challenge, "channel-a"),
    );
    const fresh = createChallenge(challenge.roomId);
    assert.equal(
      verifyProof(
        await roomIdentity(directory).prove(player, fresh, "new-channel"),
        fresh,
        "new-channel",
      ),
      key,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("重复签名不重写身份文件，并发首次创建不互相覆盖，且能察觉外部损坏或删除", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tarp-identity-stable-"));
  const file = join(directory, "room-identity.json");
  try {
    const player = { id: randomUUID(), nickname: "玩家" };
    const id = roomIdentity(directory);
    const roomId = randomUUID();
    const [first, second] = await Promise.all([
      id.prove(player, createChallenge(roomId), "binding-1"),
      id.prove(player, createChallenge(roomId), "binding-2"),
    ]);
    assert.equal(first.publicKey, second.publicKey);
    const before = await stat(file);
    await Bun.sleep(20);
    const third = await id.prove(player, createChallenge(roomId), "binding-3");
    assert.equal(third.publicKey, first.publicKey);
    const after = await stat(file);
    assert.equal(after.ino, before.ino);
    assert.equal(after.mtimeMs, before.mtimeMs);

    await writeFile(file, "{broken", "utf8");
    await assert.rejects(id.prove(player, createChallenge(roomId), "binding-4"));

    await rm(file);
    const recreated = await id.prove(player, createChallenge(roomId), "binding-5");
    assert.notEqual(recreated.publicKey, first.publicKey);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
