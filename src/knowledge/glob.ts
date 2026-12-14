// Path globs for source configs (Knowledge Library §6.2): matched against the whole path, case-sensitively. `*` and `?`
// stay within one segment; `**` matches any number of segments, none included, so `docs/**/*.md` matches `docs/a.md`.
// An entry without wildcards is an exact path.

const cache = new Map<string, RegExp>();

export function globRegExp(glob: string): RegExp {
  let re = cache.get(glob);
  if (re) return re;
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        const slashAfter = glob[i + 2] === "/";
        const slashBefore = i === 0 || glob[i - 1] === "/";
        if (slashBefore && slashAfter) { out += "(?:[^/]+/)*"; i += 2; continue; }      // "**/": zero or more segments
        if (slashBefore && i + 2 === glob.length) { out += ".*"; i += 1; continue; }      // trailing "/**"
        out += ".*"; i += 1; continue;
      }
      out += "[^/]*";
    } else if (c === "?") out += "[^/]";
    else out += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  re = new RegExp(`^${out}$`);
  if (cache.size > 500) cache.clear();
  cache.set(glob, re);
  return re;
}

export const matchesAny = (path: string, globs: readonly string[]) => globs.some((g) => globRegExp(g).test(path));
