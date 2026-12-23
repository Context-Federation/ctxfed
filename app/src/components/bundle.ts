// The memories in a file from "Download everything": the ZIP as it is, or the .cfcontext.json that is in it.

const MOST = 5 * 1024 * 1024;
export class NotOurs extends Error {}
export class TooBig extends Error {}

/** The JSON of a context bundle. From a ZIP only that one file is taken, by the list at its end (also after somebody packed it again). */
export async function readBundle(file: File): Promise<unknown> {
  const sig = new DataView(await file.slice(0, 4).arrayBuffer());
  const text = sig.byteLength === 4 && sig.getUint32(0, true) === 0x04034b50 ? await fromZip(file) : file.size > MOST ? null : await file.text();
  if (text === null) throw new TooBig();
  try { return JSON.parse(text); } catch { throw new NotOurs(); }
}

async function fromZip(file: File): Promise<string | null> {
  const from = Math.max(0, file.size - 65_557), end = new DataView(await file.slice(from).arrayBuffer());
  let at = end.byteLength - 22;
  while (at >= 0 && end.getUint32(at, true) !== 0x06054b50) at--;
  if (at < 0) throw new NotOurs();
  let size = end.getUint32(at + 12, true), start = end.getUint32(at + 16, true);
  // More than 65,535 files, or more than 4 GB: the numbers are in a longer record, and what stands before the end says where.
  if ((start === 0xffffffff || size === 0xffffffff) && at >= 20 && end.getUint32(at - 20, true) === 0x07064b50) {
    const from64 = Number(end.getBigUint64(at - 12, true)), long = new DataView(await file.slice(from64, from64 + 56).arrayBuffer());
    if (long.byteLength < 56 || long.getUint32(0, true) !== 0x06064b50) throw new NotOurs();
    size = Number(long.getBigUint64(40, true)); start = Number(long.getBigUint64(48, true));
  }
  if (size > MOST * 20) return null;
  const list = new DataView(await file.slice(start, start + size).arrayBuffer());
  for (let p = 0; p + 46 <= list.byteLength && list.getUint32(p, true) === 0x02014b50;) {
    const u16 = (o: number) => list.getUint16(p + o, true), u32 = (o: number) => list.getUint32(p + o, true), named = u16(28);
    if (p + 46 + named > list.byteLength) break;
    const name = new TextDecoder().decode(new Uint8Array(list.buffer, p + 46, named));
    if (/(^|\/)context\.cfcontext\.json$/.test(name) && !name.startsWith("__MACOSX/")) {
      if (u32(24) > MOST || u32(20) > MOST) return null;
      const head = new DataView(await file.slice(u32(42), u32(42) + 30).arrayBuffer());
      if (head.byteLength < 30) throw new NotOurs();
      const data = u32(42) + 30 + head.getUint16(26, true) + head.getUint16(28, true), packed = file.slice(data, data + u32(20));
      return u16(10) === 0 ? packed.text() : u16(10) === 8 ? inflate(packed) : Promise.reject(new NotOurs());
    }
    p += 46 + named + u16(30) + u16(32);
  }
  throw new NotOurs();
}

/** Unpacked, but never more than this page takes, whatever the file says about its size. */
async function inflate(packed: Blob): Promise<string | null> {
  const reader = packed.stream().pipeThrough(new DecompressionStream("deflate-raw")).getReader(), parts: Uint8Array<ArrayBuffer>[] = [];
  try {
    for (let n = 0; ;) {
      const { done, value } = await reader.read();
      if (done) return await new Blob(parts).text();
      parts.push(value as Uint8Array<ArrayBuffer>); n += value.length;
      if (n > MOST) { void reader.cancel(); return null; }
    }
  } catch { throw new NotOurs(); }
}
