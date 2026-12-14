import { loadFixtures, runFixture } from "./conformance.js";
import { FAKE_INDEX, FakeEmbedder } from "./fake-embedder.js";

// --semantic: with hybrid search on (a stand-in embedder), so F26 applies.
const semantic = process.argv.includes("--semantic");
const only = process.argv.slice(2).filter((a) => !a.startsWith("--"));
let failed = 0;
for (const f of loadFixtures().filter((f) => !only.length || only.includes(f.id))) {
  const o = await runFixture(f, undefined, semantic ? { embedder: () => new FakeEmbedder(), index: FAKE_INDEX } : {});
  console.log(`${o.skipped ? "skip" : o.failures.length ? "FAIL" : "pass"}  ${o.id.padEnd(4)} ${o.title}${o.skipped ? ` (${o.skipped})` : ""}`);
  for (const msg of o.failures) console.log(`        ${msg}`);
  if (o.failures.length && o.required) failed++;
}
console.log(failed ? `\n${failed} required fixture(s) failed` : "\nAll required fixtures pass");
process.exit(failed ? 1 : 0);
