const LETTERS: Record<string, string> = { ß: "ss", æ: "ae", œ: "oe", ø: "o", ł: "l", đ: "d", ð: "d", þ: "th", ı: "i" };
/** "Apollo Labs" → "apollo-labs", as the server makes it (shortName in src/names.ts); "" when nothing in it can be used. */
export const slugify = (name: string) => name.normalize("NFKD").replace(/\p{M}+/gu, "").toLowerCase().replace(/[ßæœøłđðþı]/g, (c) => LETTERS[c]).replace(/[^a-z0-9]+/g, "-").replace(/^-+/, "").slice(0, 40).replace(/-+$/, "");
/** What a short name may look like. */
export const SHORT_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
