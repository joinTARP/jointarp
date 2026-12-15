import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  verify,
} from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { isMissingFile, withFileMutation } from "@jointarp/core/node/storage/file-queue";
import { StructuredFileError } from "@jointarp/core/node/storage/structured-file";
import { writeFileAtomic } from "@jointarp/core/node/storage/write-file-atomic";
import { playerSchema, type Player } from "@jointarp/core/shared/game";
import { z } from "zod";

export const challengeSchema = z.object({
  roomId: z.string().uuid(),
  nonce: z.string().regex(/^[a-f0-9]{64}$/),
});
export type IdentityChallenge = z.infer<typeof challengeSchema>;
export const proofSchema = z.object({
  player: playerSchema,
  publicKey: z.string().min(1).max(128),
  signature: z.string().min(1).max(128),
  nonce: challengeSchema.shape.nonce,
});
export type IdentityProof = z.infer<typeof proofSchema>;
export const createChallenge = (roomId: string): IdentityChallenge => ({
  roomId,
  nonce: randomBytes(32).toString("hex"),
});
function message(player: Player, challenge: IdentityChallenge, binding: string) {
  return Buffer.from(
    JSON.stringify(["tarp-room-auth", 1, player.id, challenge.roomId, challenge.nonce, binding]),
  );
}
export function verifyProof(input: IdentityProof, challenge: IdentityChallenge, binding: string) {
  if (input.nonce !== challenge.nonce) throw Error("身份挑战不匹配");
  try {
    const key = createPublicKey({
      key: Buffer.from(input.publicKey, "base64"),
      format: "der",
      type: "spki",
    });
    if (
      key.asymmetricKeyType !== "ed25519" ||
      !verify(
        null,
        message(input.player, challenge, binding),
        key,
        Buffer.from(input.signature, "base64"),
      )
    )
      throw Error("invalid proof");
    return createHash("sha256")
      .update(key.export({ format: "der", type: "spki" }))
      .digest("hex");
  } catch {
    throw Error("玩家身份签名无效");
  }
}
const identitySchema = z.object({ privateKey: z.string().max(4096) });

function parseIdentity(source: string, path: string) {
  let raw: unknown;
  try {
    raw = JSON.parse(source) as unknown;
  } catch {
    throw new StructuredFileError(path, "JSON 格式无效。");
  }
  const parsed = identitySchema.safeParse(raw);
  if (!parsed.success) {
    const fields = [
      ...new Set(parsed.error.issues.map((issue) => issue.path.join(".") || "根节点")),
    ];
    throw new StructuredFileError(
      path,
      `字段校验失败${fields.length ? `：${fields.join("、")}` : ""}。`,
    );
  }
  return parsed.data;
}

export function roomIdentity(directory: string) {
  const path = join(directory, "room-identity.json");
  const loadOrCreate = () =>
    withFileMutation(path, async () => {
      try {
        return parseIdentity(await readFile(path, "utf8"), path);
      } catch (error) {
        if (!isMissingFile(error)) throw error;
      }
      const identity = identitySchema.parse({
        privateKey: generateKeyPairSync("ed25519")
          .privateKey.export({ format: "pem", type: "pkcs8" })
          .toString(),
      });
      await mkdir(dirname(path), { recursive: true });
      await writeFileAtomic(path, `${JSON.stringify(identity, null, 2)}\n`, { mode: 0o600 });
      return identity;
    });
  return {
    async prove(
      player: Player,
      challenge: IdentityChallenge,
      binding: string,
    ): Promise<IdentityProof> {
      const identity = await loadOrCreate();
      const key = createPrivateKey(identity.privateKey);
      if (key.asymmetricKeyType !== "ed25519") throw Error("本机联机身份密钥无效");
      return {
        player,
        nonce: challenge.nonce,
        publicKey: createPublicKey(key).export({ format: "der", type: "spki" }).toString("base64"),
        signature: sign(null, message(player, challenge, binding), key).toString("base64"),
      };
    },
  };
}
