/**
 * A gzipped tar writer for the sandbox input (steps._tar, Python's tarfile in its default PAX
 * format). Node has no tar module; this writes ustar headers, a PAX header for long names,
 * regular files, directories and symlinks.
 */
import { lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

import { codepointCompare } from "./paths.js";

const BLOCK = 512;

function octal(n: number, width: number): string {
  return n.toString(8).padStart(width - 1, "0") + "\0";
}

function header(
  name: string,
  opts: { size: number; mode: number; mtime: number; type: string; linkname?: string },
): Buffer {
  const h = Buffer.alloc(BLOCK);
  h.write(name, 0, 100, "utf8");
  h.write(octal(opts.mode & 0o7777, 8), 100, 8, "ascii");
  h.write(octal(0, 8), 108, 8, "ascii");
  h.write(octal(0, 8), 116, 8, "ascii");
  h.write(octal(opts.size, 12), 124, 12, "ascii");
  h.write(octal(Math.max(0, Math.floor(opts.mtime)), 12), 136, 12, "ascii");
  h.fill(" ", 148, 156);
  h.write(opts.type, 156, 1, "ascii");
  if (opts.linkname) h.write(opts.linkname, 157, 100, "utf8");
  h.write("ustar\0", 257, 6, "ascii");
  h.write("00", 263, 2, "ascii");
  let sum = 0;
  for (const b of h) sum += b;
  h.write(octal(sum, 7) + " ", 148, 8, "ascii");
  return h;
}

function pad(data: Buffer): Array<Buffer> {
  const rest = data.length % BLOCK;
  return rest ? [data, Buffer.alloc(BLOCK - rest)] : [data];
}

/** One PAX record: "<len> key=value\n", where len counts the whole record. */
function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`;
  let len = Buffer.byteLength(body) + 1;
  while (Buffer.byteLength(String(len) + body) !== len) len = Buffer.byteLength(String(len) + body);
  return String(len) + body;
}

export class TarWriter {
  private readonly parts: Array<Buffer> = [];

  private entry(name: string, data: Buffer, mode: number, mtime: number, type: string, linkname = ""): void {
    const pax: Array<string> = [];
    if (Buffer.byteLength(name) > 100) pax.push(paxRecord("path", name));
    if (Buffer.byteLength(linkname) > 100) pax.push(paxRecord("linkpath", linkname));
    if (pax.length > 0) {
      const body = Buffer.from(pax.join(""), "utf8");
      this.parts.push(header("././@PaxHeader", { size: body.length, mode: 0o644, mtime, type: "x" }), ...pad(body));
    }
    const short = Buffer.from(name, "utf8").subarray(0, 100).toString("utf8");
    this.parts.push(header(short, { size: data.length, mode, mtime, type, linkname: linkname.slice(0, 100) }));
    if (data.length > 0) this.parts.push(...pad(data));
  }

  /** A regular file with the given bytes (tarfile.addfile with a TarInfo, mode 0644). */
  addFile(name: string, data: Uint8Array, mode = 0o644, mtime = Date.now() / 1000): void {
    this.entry(name, Buffer.from(data), mode, mtime, "0");
  }

  /** A local file or directory tree under the archive name `arc` (tarfile.add, recursive, symlinks kept). */
  addPath(arc: string, local: string): void {
    const st = lstatSync(local);
    const mtime = st.mtimeMs / 1000;
    if (st.isSymbolicLink()) {
      this.entry(arc, Buffer.alloc(0), st.mode, mtime, "2", readlinkSync(local));
    } else if (st.isDirectory()) {
      this.entry(arc + "/", Buffer.alloc(0), st.mode, mtime, "5");
      for (const name of readdirSync(local).sort(codepointCompare)) this.addPath(`${arc}/${name}`, join(local, name));
    } else if (st.isFile()) {
      this.entry(arc, readFileSync(local), st.mode, mtime, "0");
    }
    // Sockets, FIFOs and devices are skipped.
  }

  /** The finished archive, gzipped. */
  gzip(): Buffer {
    return gzipSync(Buffer.concat([...this.parts, Buffer.alloc(BLOCK * 2)]));
  }
}
