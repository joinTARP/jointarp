import { createHash } from "node:crypto";
import { constants as fsConstants, createReadStream, createWriteStream } from "node:fs";
import { cp, mkdir, mkdtemp, open, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { constants, createZstdDecompress } from "node:zlib";

import { configFilePath } from "@jointarp/module/node/config-file";
import { loadModuleMetadata } from "@jointarp/module/node/module-metadata";
import {
  releasePackageUrl,
  repositoryPattern,
  versionPattern,
  type ModuleRelease,
} from "@shared/module-import";
import { z } from "zod";

import { publishModule } from "./module-import";

const maxPackage = 512 * 1024 ** 2;
const maxTar = 2 * 1024 ** 3;
const manifestSchema = z.strictObject({
  formatVersion: z.literal(1),
  id: z.string().regex(repositoryPattern),
  version: z.string().max(32).regex(versionPattern),
});

function limitBytes(limit: number, hash?: ReturnType<typeof createHash>) {
  let bytes = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      bytes += chunk.length;
      if (bytes > limit) return done(new Error("模组包超过大小限制。"));
      hash?.update(chunk);
      done(null, chunk);
    },
  });
}

async function download(release: ModuleRelease, target: string) {
  const signal = AbortSignal.timeout(120_000);
  let response = await fetch(releasePackageUrl(release), { redirect: "manual", signal });
  if ([301, 302, 303, 307, 308].includes(response.status)) {
    const location = response.headers.get("location");
    await response.body?.cancel();
    const next = location && new URL(location);
    if (
      !next ||
      next.origin !== "https://release-assets.githubusercontent.com" ||
      next.username ||
      next.password
    )
      throw new Error("模组包下载跳转地址无效。");
    response = await fetch(next, { redirect: "error", signal });
  }
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error(`模组包下载失败（HTTP ${response.status}）。`);
  }
  const hash = createHash("sha256");
  await pipeline(
    Readable.from(response.body),
    limitBytes(maxPackage, hash),
    createWriteStream(target, { flags: "wx" }),
    { signal },
  );
  if (hash.digest("hex") !== release.sha256) throw new Error("模组包 SHA-256 校验失败。");
}

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
function tarText(field: Buffer): string {
  const end = field.indexOf(0);
  return utf8.decode(end < 0 ? field : field.subarray(0, end));
}

function tarNumber(field: Buffer): number {
  const value = tarText(field).trim();
  if (!/^[0-7]+$/u.test(value)) throw new Error("模组包 TAR 数值字段无效。");
  return Number.parseInt(value, 8);
}

function paxPath(data: Buffer): string | undefined {
  let path: string | undefined;
  for (let offset = 0; offset < data.length;) {
    const space = data.indexOf(32, offset);
    const length = data.toString("ascii", offset, space);
    const end = offset + Number(length);
    const equals = data.indexOf(61, space + 1);
    if (
      space < 0 ||
      !/^[1-9]\d{0,5}$/u.test(length) ||
      end > data.length ||
      equals <= space + 1 ||
      equals >= end - 1 ||
      data[end - 1] !== 10
    )
      throw new Error("模组包 PAX 扩展头无效。");
    const key = utf8.decode(data.subarray(space + 1, equals));
    if (key === "path" && path === undefined)
      path = utf8.decode(data.subarray(equals + 1, end - 1));
    else if (
      !["mtime", "atime", "ctime", "uid", "gid", "uname", "gname", "hdrcharset"].includes(key) &&
      !key.startsWith("LIBARCHIVE.xattr.") &&
      !key.startsWith("SCHILY.xattr.")
    )
      throw new Error(`模组包包含不支持的 PAX 字段：${key}`);
    offset = end;
  }
  return path;
}

async function extractTar(archive: string, destination: string) {
  const file = await open(archive, "r");
  const header = Buffer.alloc(512);
  const entries = new Set<string>();
  const paths = new Map<string, string>();
  try {
    const length = (await file.stat()).size;
    let offset = 0;
    let endBlocks = 0;
    let pax: { path?: string } | undefined;
    let count = 0;
    while (offset + 512 <= length) {
      if ((await file.read(header, 0, 512, offset)).bytesRead !== 512) break;
      offset += 512;
      if (header.every((byte) => byte === 0)) {
        if (pax) break;
        if (++endBlocks === 2) {
          if (!entries.has("manifest.json") || !entries.has("LICENSE"))
            throw new Error("模组包缺少 manifest.json 或 LICENSE。");
          const trailing = createReadStream(archive, { start: offset });
          for await (const chunk of trailing) {
            if (chunk.some((byte: number) => byte !== 0))
              throw new Error("模组包 TAR 结束标记后含有额外数据。");
          }
          return;
        }
        continue;
      }
      const magic = header.toString("ascii", 257, 263);
      const checksum = header.reduce(
        (sum, byte, index) => sum + (index >= 148 && index < 156 ? 32 : byte),
        0,
      );
      if (
        endBlocks ||
        !["ustar\0", "ustar "].includes(magic) ||
        checksum !== tarNumber(header.subarray(148, 156))
      )
        throw new Error("模组包 TAR 头无效。");
      const size = tarNumber(header.subarray(124, 136));
      const next = offset + Math.ceil(size / 512) * 512;
      if (++count > 20_000 || next > length || size > maxPackage)
        throw new Error("模组 TAR 条目过多或大小无效。");
      if (header[156] === 120) {
        if (pax || size < 1 || size > 64 * 1024)
          throw new Error("模组包 PAX 扩展头大小或位置无效。");
        const data = Buffer.alloc(size);
        if ((await file.read(data, 0, size, offset)).bytesRead !== size) break;
        pax = { path: paxPath(data) };
        offset = next;
        continue;
      }
      const directory = header[156] === 53;
      if (!directory && header[156] !== 48 && header[156] !== 0)
        throw new Error("模组包 TAR 仅支持普通文件与目录。");
      const name = pax?.path === undefined ? tarText(header.subarray(0, 100)) : "";
      const prefix =
        pax?.path === undefined && magic === "ustar\0" ? tarText(header.subarray(345, 500)) : "";
      const path = (pax?.path ?? (prefix ? `${prefix}/${name}` : name)).replace(/\/$/u, "");
      pax = undefined;
      const parts = path.split("/");
      if (
        parts.length > 32 ||
        parts.some(
          (part) =>
            !part ||
            Buffer.byteLength(part) > 255 ||
            /^[.]{1,2}$/u.test(part) ||
            /[\\<>:"|?*\u0000-\u001f\u007f]/u.test(part) ||
            /[. ]$/u.test(part) ||
            /^(con|conin\$|conout\$|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?: *\.|$)/iu.test(part) ||
            part.toLowerCase() === ".git",
        ) ||
        (parts[0] === "module"
          ? parts.length === 1 && !directory
          : parts.length !== 1 || directory || !["manifest.json", "LICENSE"].includes(path))
      )
        throw new Error(`模组包含无效路径：${path}`);
      let ancestor = "";
      for (const part of parts) {
        ancestor += ancestor ? `/${part}` : part;
        const key = ancestor.normalize("NFC").toLowerCase();
        const previous = paths.get(key);
        if (previous && previous !== ancestor) throw new Error(`模组包含冲突路径：${path}`);
        paths.set(key, ancestor);
      }
      if (entries.has(path) || entries.size >= 10_000)
        throw new Error(`模组 TAR 条目重复或过多：${path}`);
      entries.add(path);
      if ((directory && size !== 0) || (path === "manifest.json" && size > 4096))
        throw new Error(`模组条目大小无效：${path}`);
      const target = join(destination, ...parts);
      if (directory) await mkdir(target, { recursive: true });
      else {
        await mkdir(dirname(target), { recursive: true });
        const input = size
          ? createReadStream(archive, { start: offset, end: offset + size - 1 })
          : Readable.from([]);
        await pipeline(input, createWriteStream(target, { flags: "wx", mode: 0o600 }));
      }
      offset = next;
    }
    throw new Error("模组包 TAR 不完整。");
  } finally {
    await file.close();
  }
}

export async function importModulePackage(directory: string, source: string | ModuleRelease) {
  const temporary = await mkdtemp(join(tmpdir(), "tarp-package-"));
  try {
    const archive = join(temporary, "package.tar");
    const extracted = join(temporary, "extracted");
    const compressed = typeof source === "string" ? source : join(temporary, "download.tarp");
    if (typeof source !== "string") await download(source, compressed);
    const packageFile = await open(compressed, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
    try {
      const info = await packageFile.stat();
      if (!info.isFile() || info.size > maxPackage)
        throw new Error("请选择不超过 512 MiB 的 .tarp 文件。");
      await pipeline(
        packageFile.createReadStream({ autoClose: false }),
        limitBytes(maxPackage),
        createZstdDecompress({ params: { [constants.ZSTD_d_windowLogMax]: 27 } }),
        limitBytes(maxTar),
        createWriteStream(archive, { flags: "wx" }),
      );
    } finally {
      await packageFile.close();
    }
    if (typeof source !== "string") await rm(compressed);
    await extractTar(archive, extracted);
    await rm(archive);
    const manifest = manifestSchema.parse(
      JSON.parse(await readFile(join(extracted, "manifest.json"), "utf8")),
    );
    const content = join(extracted, "module");
    if (
      !configFilePath(content, "module") ||
      (await loadModuleMetadata(content)).version !== manifest.version
    )
      throw new Error("模组配置版本与包清单不一致。");
    if (
      typeof source !== "string" &&
      (manifest.id.toLowerCase() !== source.repository.toLowerCase() ||
        manifest.version !== source.version)
    )
      throw new Error("模组包标识或版本与下载链接不一致。");
    const id = manifest.id.toLowerCase();
    const folder = id.replace("/", "@");
    const name =
      folder.length <= 60
        ? folder
        : `${folder.slice(0, 47)}-${createHash("sha256").update(id).digest("hex").slice(0, 12)}`;
    return await publishModule(directory, `${name}-v${manifest.version}`, async (staging) => {
      const ready = join(staging, "package");
      await cp(extracted, ready, { recursive: true });
      return ready;
    });
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}
