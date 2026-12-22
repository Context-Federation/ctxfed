import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { SERVER_VERSION } from "../src/cf.js";

it("tells AI tools the version of the package", () => {
  expect(SERVER_VERSION).toBe(JSON.parse(readFileSync("package.json", "utf8")).version);
});
