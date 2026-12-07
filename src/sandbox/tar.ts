/**
 * The smallest tar (ustar) the container sandbox needs: plain files in, plain files out. Files go
 * into a container on its standard input and results come back on its standard output, so no host
 * folder is ever mounted into it.
 */

const BLOCK = 512;

function field(header: Buffer, offset: number, length: number, value: string): void {
  header.write(value, offset, length, "ascii");
}

function octal(value: number, length: number): string {
  return value.toString(8).padStart(length - 1, "0") + "\0";
}

/** Names in folders: no part empty, `.` or `..`, 99 characters at most (the header's name field). */
const NAME = /^(?=.{1,99}$)(?!(?:.*\/)?\.\.?(?:\/|$))[\w.-]+(?:\/[\w.-]+)*$/;

function header(name: string, size: number, type: "0" | "5"): Buffer {
  const header = Buffer.alloc(BLOCK);
  field(header, 0, 100, name);
  field(header, 100, 8, octal(type === "5" ? 0o755 : 0o644, 8));
  field(header, 108, 8, octal(0, 8));
  field(header, 116, 8, octal(0, 8));
  field(header, 124, 12, octal(size, 12));
  field(header, 136, 12, octal(0, 12));
  field(header, 148, 8, "        ");
  field(header, 156, 1, type);
  field(header, 257, 6, "ustar\0");
  field(header, 263, 2, "00");
  let sum = 0;
  for (const byte of header) sum += byte;
  field(header, 148, 8, sum.toString(8).padStart(6, "0") + "\0 ");
  return header;
}

/**
 * A tar archive of the given files (name → content), all readable by everyone. Files in folders
 * (`public/index.php`) get their folders first, made by whoever unpacks it (the run's user).
 */
export function packTar(files: Record<string, string | Buffer>): Buffer {
  const parts: Buffer[] = [];
  const folders = new Set<string>();
  for (const name of Object.keys(files)) {
    if (!NAME.test(name)) throw new Error(`tar: unsupported file name ${name}`);
    const segments = name.split("/");
    for (let i = 1; i < segments.length; i++) folders.add(segments.slice(0, i).join("/") + "/");
  }
  for (const folder of [...folders].sort()) parts.push(header(folder, 0, "5"));
  for (const [name, content] of Object.entries(files)) {
    const data = typeof content === "string" ? Buffer.from(content, "utf8") : content;
    parts.push(header(name, data.length, "0"), data, Buffer.alloc((BLOCK - (data.length % BLOCK)) % BLOCK));
  }
  parts.push(Buffer.alloc(BLOCK * 2));
  return Buffer.concat(parts);
}

/** The plain files of a tar archive (name → content); folders and other entries are skipped. */
export function unpackTar(archive: Buffer): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  let offset = 0;
  while (offset + BLOCK <= archive.length) {
    const header = archive.subarray(offset, offset + BLOCK);
    if (header.every((b) => b === 0)) break;
    const name = header.toString("utf8", 0, 100).replace(/\0.*$/s, "").replace(/^\.\//, "");
    const size = parseInt(header.toString("ascii", 124, 136).replace(/\0.*$/s, "").trim() || "0", 8);
    const type = String.fromCharCode(header[156] ?? 0);
    if (!Number.isFinite(size) || size < 0) throw new Error("tar: bad size");
    const start = offset + BLOCK;
    if (start + size > archive.length) throw new Error("tar: truncated");
    if (type === "0" || type === "\0") files.set(name, archive.subarray(start, start + size));
    offset = start + Math.ceil(size / BLOCK) * BLOCK;
  }
  return files;
}
