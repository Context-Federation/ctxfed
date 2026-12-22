// The files of a skill ZIP (Skills spec §7.5), read with limits: a few hundred KB can unpack to gigabytes, so every
// size is checked before anything is unpacked and again by the size of the buffer it is unpacked into. Runs in the
// conversion process (knowledge/convert.ts), never in the server itself.
import { unzipSync } from "fflate";

export interface ZipLimits { files: number; fileBytes: number; totalBytes: number }
export class ZipError extends Error { constructor(readonly code: "limit_exceeded" | "invalid_input", message: string) { super(message); } }

/** Entries a ZIP may list, folders and macOS extras included. */
const MAX_ENTRIES = 2000;
const mb = (n: number) => `${+(n / 1048576).toFixed(1)} MB`;

/** Unpacks a skill's files. A single top folder is taken as the skill folder; folders and macOS extras are left out. */
export function unzipSkill(data: Uint8Array, limits: ZipLimits): { path: string; data: Uint8Array }[] {
  let entries = 0, files = 0, packed = 0, total = 0;
  let out: Record<string, Uint8Array>;
  try {
    // fflate unpacks into a buffer of the declared size and drops what doesn't fit, so a false size can't grow it.
    out = unzipSync(data, { filter: (f) => {
      if (++entries > MAX_ENTRIES) throw new ZipError("limit_exceeded", `That ZIP has more than ${MAX_ENTRIES} entries`);
      if (f.name.endsWith("/") || f.name.startsWith("__MACOSX/") || /(^|\/)\.DS_Store$/.test(f.name)) return false;
      if (++files > limits.files) throw new ZipError("limit_exceeded", `A skill has at most ${limits.files} files`);
      if (f.originalSize > limits.fileBytes) throw new ZipError("limit_exceeded", `"${f.name.slice(0, 255)}" is larger than ${mb(limits.fileBytes)}`);
      if ((total += f.originalSize) > limits.totalBytes) throw new ZipError("limit_exceeded", `That ZIP unpacks to more than ${mb(limits.totalBytes)}`);
      // Entries that share the same bytes make a small file cost as much as a large one.
      if ((packed += f.size) > data.length) throw new ZipError("invalid_input", "That ZIP is damaged");
      return true;
    } });
  } catch (e) {
    if (e instanceof ZipError) throw e;
    throw new ZipError("invalid_input", "That isn't a ZIP file");
  }
  let list = Object.keys(out).map((path) => ({ path, data: out[path] }));
  const tops = new Set(list.map((f) => f.path.split("/")[0]));
  if (!list.some((f) => f.path === "SKILL.md") && tops.size === 1 && list.every((f) => f.path.includes("/"))) {
    const top = [...tops][0];
    list = list.map((f) => ({ ...f, path: f.path.slice(top.length + 1) }));
  }
  return list;
}
