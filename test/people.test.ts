// The people in all the spaces somebody owns (peopleOf, inviteToSpaces, takeOutOfSpaces): what a page about the people
// someone pays for is built on. An owner learns nothing here that the spaces' own pages don't say.
import { beforeEach, describe, expect, it } from "vitest";
import { CF } from "../src/cf.js";
import { addMember, addUser, createSharedSpace, inviteToSpace, pendingSpaceInvites } from "../src/hosted/accounts.js";
import { inviteToSpaces, peopleOf, takeOutOfSpaces } from "../src/hosted/people.js";

let cf: CF;
const identity = (user: string, email: string, verified = 1) => cf.store.db.prepare("INSERT INTO identities (issuer, subject, user, email, verified, created_at) VALUES ('i', ?, ?, ?, ?, ?)").run(`${user}-${email}`, user, email, verified, new Date().toISOString());
const waiting = (path: string) => pendingSpaceInvites(cf, path).map((i) => i.email);

beforeEach(() => {
  cf = new CF();
  cf.store.db.exec("CREATE TABLE IF NOT EXISTS identities (issuer TEXT NOT NULL, subject TEXT NOT NULL, user TEXT NOT NULL, email TEXT, verified INTEGER, created_at TEXT NOT NULL, PRIMARY KEY (issuer, subject))");
  for (const [id, label] of [["sarah", "Sarah"], ["rob", "Rob"], ["ana", "Ana"], ["eve", "Eve"]]) { addUser(cf, id, label); identity(id, `${id}@example.com`); }
  createSharedSpace(cf, { path: "novapay", owner: "sarah", name: "NovaPay" });
  createSharedSpace(cf, { path: "novapay/payments", owner: "sarah", name: "Payments" });
  createSharedSpace(cf, { path: "novapay/board", owner: "sarah", name: "Board", restricted: true });
  createSharedSpace(cf, { path: "secret", owner: "eve", name: "Secret plans" });
  addMember(cf, "novapay", "rob", "editor"); addMember(cf, "secret", "rob", "reader"); addMember(cf, "secret", "sarah", "editor"); addMember(cf, "secret", "ana", "reader");
});

describe("people in the spaces somebody owns", () => {
  it("lists only spaces they own, and nobody they know only from elsewhere", () => {
    inviteToSpace(cf, "novapay/board", "new@example.com", "reader", "sarah"); inviteToSpace(cf, "novapay/board", "rob@example.com", "editor", "sarah");
    inviteToSpace(cf, "secret", "other@example.com", "reader", "eve");
    const { spaces, people } = peopleOf(cf, "sarah");
    expect(spaces.map((s) => [s.path, s.comes_with])).toEqual(expect.arrayContaining([["novapay", null], ["novapay/payments", "novapay"], ["novapay/board", null]]));
    expect(spaces).toHaveLength(3);
    expect(people.map((p) => [p.label, p.email, p.spaces.map((s) => `${s.path}${s.waiting ? "?" : ""}`)])).toEqual([[null, "new@example.com", ["novapay/board?"]], ["Rob", "rob@example.com", ["novapay", "novapay/board?"]]]);
    expect(JSON.stringify([spaces, people])).not.toMatch(/ecret|Ana|other@/);
    expect(peopleOf(cf, "rob")).toEqual({ spaces: [], people: [] });
  });

  it("an address with an account looks like one without", () => {
    inviteToSpaces(cf, "sarah", "ana@example.com", ["novapay"]); inviteToSpaces(cf, "sarah", "nobody@example.com", ["novapay"]);
    const [a, b] = ["ana@example.com", "nobody@example.com"].map((e) => peopleOf(cf, "sarah").people.find((p) => p.email === e)!);
    expect({ ...a, email: "" }).toEqual({ ...b, email: "" });
    expect(a.user).toBeNull();
  });

  it("invites to several spaces, or to none when one isn't theirs", () => {
    expect(() => inviteToSpaces(cf, "sarah", "new@example.com", ["novapay", "secret"])).toThrow(/spaces you own/);
    expect(() => inviteToSpaces(cf, "sarah", "new@example.com", ["novapay", "~"])).toThrow(/spaces you own/);
    expect(() => inviteToSpaces(cf, "rob", "new@example.com", ["novapay"])).toThrow(/spaces you own/);
    expect(() => inviteToSpaces(cf, "sarah", "not an address", ["novapay", "novapay/board"])).toThrow(/email/);
    expect([...waiting("novapay"), ...waiting("novapay/board"), ...waiting("secret")]).toEqual([]);
    // Payments comes with NovaPay; Rob is in NovaPay already.
    expect(inviteToSpaces(cf, "sarah", "New@Example.com", ["novapay", "novapay/payments", "novapay/board"]).sort()).toEqual(expect.arrayContaining([expect.stringContaining("Board"), "NovaPay"]));
    expect(waiting("novapay/payments")).toEqual([]);
    expect(inviteToSpaces(cf, "sarah", "rob@example.com", ["novapay"])).toEqual([]);
    expect(waiting("novapay")).toEqual(["new@example.com"]);
  });

  it("takes someone out of all of them, and never out of somebody else's", () => {
    inviteToSpace(cf, "novapay/board", "rob@example.com", "editor", "sarah");
    expect(takeOutOfSpaces(cf, "sarah", "ROB@example.com").still).toEqual([]);
    expect(peopleOf(cf, "sarah").people).toEqual([]);
    expect(waiting("novapay/board")).toEqual([]);
    expect(peopleOf(cf, "eve").people.map((p) => p.label)).toContain("Rob");
    expect(takeOutOfSpaces(cf, "sarah", "ana@example.com")).toEqual({ out: [], still: [] });
  });
});
