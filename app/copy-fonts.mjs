// Copies the app's two typefaces (Latin subsets) to ../assets/fonts, so the server-rendered sign-in and consent
// pages use the same fonts without loading anything from another site.
import { copyFileSync, mkdirSync } from "node:fs";
const out = new URL("../assets/fonts/", import.meta.url);
mkdirSync(out, { recursive: true });
for (const [pkg, name] of [["schibsted-grotesk", "schibsted-grotesk"], ["newsreader", "newsreader"]])
  for (const sub of ["latin", "latin-ext"])
    copyFileSync(new URL(`./node_modules/@fontsource-variable/${pkg}/files/${name}-${sub}-wght-normal.woff2`, import.meta.url), new URL(`${name}-${sub}.woff2`, out));
