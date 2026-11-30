import { describe, expect, it } from "vitest";
import { guardedGetText, isPublicAddress } from "../src/hosted/netguard.js";

describe("SSRF guard for client metadata fetches", () => {
  it("classifies addresses", () => {
    for (const a of ["127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1",
                     "::1", "::", "fe80::1", "fd00::1", "::ffff:127.0.0.1", "::ffff:169.254.169.254"]) {
      expect(isPublicAddress(a), a).toBe(false);
    }
    for (const a of ["1.1.1.1", "142.250.74.14", "2606:4700:4700::1111", "::ffff:8.8.8.8"]) expect(isPublicAddress(a), a).toBe(true);
    expect(isPublicAddress("not-an-ip")).toBe(false);
  });

  it("refuses internal destinations, by literal address and by hostname", async () => {
    expect(await guardedGetText("https://127.0.0.1/client.json")).toBeUndefined();
    expect(await guardedGetText("https://169.254.169.254/computeMetadata/v1/")).toBeUndefined();
    expect(await guardedGetText("https://[::1]/x")).toBeUndefined();
    expect(await guardedGetText("https://localhost/client.json")).toBeUndefined();   // resolves to loopback
    expect(await guardedGetText("http://example.com/client.json")).toBeUndefined();  // https only
  });
});
