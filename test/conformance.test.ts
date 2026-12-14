import { describe, expect, it } from "vitest";
import { loadFixtures, runFixture } from "./conformance.js";
import { FAKE_INDEX, FakeEmbedder } from "./fake-embedder.js";

describe("conformance fixtures (spec §12)", () => {
  for (const f of loadFixtures()) {
    it(`${f.id} ${f.title}`, async () => {
      const o = await runFixture(f);
      expect(o.failures).toEqual([]);
    });
  }
});

// The same fixtures with semantic search on (§6.2.1): F26 applies, and nothing else may change its verdict.
describe("conformance fixtures with hybrid search (spec §6.2.1)", () => {
  for (const f of loadFixtures()) {
    it(`${f.id} ${f.title}`, async () => {
      const o = await runFixture(f, undefined, { embedder: () => new FakeEmbedder(), index: FAKE_INDEX });
      expect(o.skipped ?? "").not.toBe("needs search mode semantic");
      expect(o.failures).toEqual([]);
    });
  }
});
