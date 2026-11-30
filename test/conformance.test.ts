import { describe, expect, it } from "vitest";
import { loadFixtures, runFixture } from "./conformance.js";

describe("conformance fixtures (spec §12)", () => {
  for (const f of loadFixtures()) {
    it(`${f.id} ${f.title}`, async () => {
      const o = await runFixture(f);
      expect(o.failures).toEqual([]);
    });
  }
});
