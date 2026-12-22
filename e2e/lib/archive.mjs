// Minimal, dependency-free archive writers.
// Output is deterministic (fixed timestamps, sorted entries) so zipSHA256 and snapshots stay stable.

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import crypto from "node:crypto";

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

/** Lists files under dir recursively as sorted forward-slash relative paths. */
export function listFiles(dir) {
  const result = [];
  const walk = (rel) => {
    for (const ent of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const child = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) walk(child);
      else if (ent.isFile()) result.push(child);
    }
  };
  walk("");
  return result.sort();
}

/** Lists directories (with a trailing "/") and files under dir recursively, sorted. */
export function listEntries(dir) {
  const result = [];
  const walk = (rel) => {
    for (const ent of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const child = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        result.push(`${child}/`);
        walk(child);
      } else if (ent.isFile()) {
        result.push(child);
      }
    }
  };
  walk("");
  return result.sort();
}

/**
 * Creates a zip (stored, no compression).
 * @param {{name: string, data: Buffer}[]} entries
 */
export function createZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  const DOS_DATE = 0x21; // 1980-01-01
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // utf-8 names
    local.writeUInt16LE(0, 8); // stored
    local.writeUInt16LE(0, 10); // time
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    // extra, comment, disk, internal attrs, external attrs = 0
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);

    offset += local.length + nameBuf.length + data.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, end]);
}

/** Zips dir (paths relative to dir), with directory entries like most zip tools write. */
export function zipDirectory(dir) {
  return createZip(
    listEntries(dir).map((name) => ({ name, data: name.endsWith("/") ? Buffer.alloc(0) : fs.readFileSync(path.join(dir, name)) })),
  );
}

function tarHeader(name, size, isDir) {
  const nameBuf = Buffer.from(name, "utf8");
  if (nameBuf.length > 100) throw new Error(`tar entry name too long: ${name}`);
  const h = Buffer.alloc(512);
  nameBuf.copy(h, 0);
  const octal = (value, len) => value.toString(8).padStart(len - 1, "0") + "\0";
  h.write(octal(isDir ? 0o755 : 0o644, 8), 100, "ascii");
  h.write(octal(0, 8), 108, "ascii"); // uid
  h.write(octal(0, 8), 116, "ascii"); // gid
  h.write(octal(size, 12), 124, "ascii");
  h.write(octal(0, 12), 136, "ascii"); // mtime
  h.write("        ", 148, "ascii"); // checksum placeholder
  h.write(isDir ? "5" : "0", 156, "ascii");
  h.write("ustar\0", 257, "ascii");
  h.write("00", 263, "ascii");
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += h[i];
  h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, "ascii");
  return h;
}

/**
 * Creates a .tar.gz.
 * @param {{name: string, data?: Buffer}[]} entries entries without data are directories
 */
export function createTarGz(entries) {
  const parts = [];
  for (const { name, data } of entries) {
    const isDir = data == null;
    parts.push(tarHeader(name, isDir ? 0 : data.length, isDir));
    if (!isDir) {
      parts.push(data);
      const pad = (512 - (data.length % 512)) % 512;
      if (pad) parts.push(Buffer.alloc(pad));
    }
  }
  parts.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(parts), { level: 9 });
}

/**
 * Creates a .unitypackage.
 * @param {{guid: string, pathname: string, meta: Buffer|string, asset?: Buffer|string}[]} assets
 */
export function createUnityPackage(assets) {
  const entries = [];
  for (const { guid, pathname, meta, asset } of assets) {
    entries.push({ name: `${guid}/` });
    if (asset != null) entries.push({ name: `${guid}/asset`, data: Buffer.from(asset) });
    entries.push({ name: `${guid}/asset.meta`, data: Buffer.from(meta) });
    entries.push({ name: `${guid}/pathname`, data: Buffer.from(pathname, "utf8") });
  }
  return createTarGz(entries);
}
