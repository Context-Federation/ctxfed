// The people in all the spaces somebody owns (peopleOf, inviteToSpaces, takeOutOfSpaces): what a page about the people
// someone pays for is built on. An owner learns nothing here that the spaces' own pages don't say.
import { beforeEach, describe, expect, it } from "vitest";
import { CF } from "../src/cf.js";
import { addMember, addUser, createSharedSpace, invitesForUser, inviteToSpace, pendingSpaceInvites, removeFromSpace, sharedSpaceByPath } from "../src/hosted/accounts.js";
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
    expect({ ...a, email: "", emails: [] }).toEqual({ ...b, email: "", emails: [] });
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
    expect(takeOutOfSpaces(cf, "sarah", "ana@example.com")).toEqual({ out: [], still: [], withdrawn: 0 });
  });
});

describe("nobody gets back in, or stays in, unseen", () => {
  const invites = () => cf.store.db.prepare("SELECT email, space FROM space_invites").all();
  beforeEach(() => { createSharedSpace(cf, { path: "novapay/payments/api", owner: "sarah", name: "Api" }); });

  it("three levels: no invitation to a space somebody is in through one around it", () => {
    expect(inviteToSpaces(cf, "sarah", "rob@example.com", ["novapay/payments/api"])).toEqual([]);
    expect(invites()).toEqual([]);
    // Somebody new, the innermost and the outermost ticked: one invitation is enough.
    expect(inviteToSpaces(cf, "sarah", "new@example.com", ["novapay/payments/api", "novapay"])).toEqual(["NovaPay"]);
    expect(inviteToSpaces(cf, "sarah", "new@example.com", ["novapay/payments/api"])).toEqual([]);
    expect(invites()).toHaveLength(1);
  });

  it("taking somebody out leaves nothing to accept, also when an invitation wasn't listed", () => {
    inviteToSpace(cf, "novapay/payments/api", "rob@example.com", "editor", "sarah");         // from the space's own page, or from before
    expect(peopleOf(cf, "sarah").people[0].spaces.map((s) => s.path)).toEqual(["novapay"]);
    expect(takeOutOfSpaces(cf, "sarah", "rob@example.com")).toEqual({ out: ["NovaPay"], still: [], withdrawn: 0 });
    expect(invites()).toEqual([]);
    expect(invitesForUser(cf, "rob")).toEqual([]);
    // The same on the space's own page.
    addMember(cf, "novapay", "rob", "editor"); inviteToSpace(cf, "novapay/payments/api", "rob@example.com", "editor", "sarah"); inviteToSpace(cf, "novapay/board", "rob@example.com", "editor", "sarah");
    removeFromSpace(cf, "sarah", "novapay", "rob", false);
    expect(invitesForUser(cf, "rob").map((i) => i.space)).toEqual(["novapay/board"]);        // this one was listed: hers to cancel
  });

  it("says where they still are only when somebody else owns the space around it", () => {
    addMember(cf, "secret", "sarah", "editor"); createSharedSpace(cf, { path: "secret/plans", owner: "eve", name: "Plans" }); addMember(cf, "secret/plans", "sarah", "owner");
    expect(takeOutOfSpaces(cf, "sarah", "rob@example.com")).toEqual({ out: ["NovaPay"], still: [expect.stringContaining("Plans")], withdrawn: 0 });
  });

  it("finds somebody by any address of theirs that was checked, and shows the one the owner used", () => {
    identity("rob", "rob@work.example"); identity("ana", "rob@home.example", 0);
    expect(peopleOf(cf, "sarah").people).toHaveLength(1);
    inviteToSpace(cf, "novapay/board", "rob@example.com", "reader", "sarah");
    expect(peopleOf(cf, "sarah").people.map((p) => [p.label, p.email, p.spaces.length])).toEqual([["Rob", "rob@example.com", 2]]);
    inviteToSpace(cf, "novapay/board", "rob@home.example", "reader", "sarah");                // not checked: another person, as far as anyone knows
    expect(peopleOf(cf, "sarah").people).toHaveLength(2);
    takeOutOfSpaces(cf, "sarah", "rob@example.com");
    expect(cf.store.members().some((m) => m.user === "rob" && m.space === sharedSpaceByPath(cf, "novapay")!.id)).toBe(false);
  });

  it("shows a short name only where the typed ones don't tell two spaces apart", () => {
    createSharedSpace(cf, { path: "north", owner: "sarah", name: "Northern Europe expansion 2027" });
    createSharedSpace(cf, { path: "club", owner: "sarah", name: "Book club" }); createSharedSpace(cf, { path: "club-2", owner: "sarah", name: "Book Club" });
    createSharedSpace(cf, { path: "cyr", owner: "sarah", name: "NovaP\u0430y" });               // a Cyrillic a
    expect(peopleOf(cf, "sarah").spaces.map((s) => s.name).filter((n) => /North|lub|cyr/.test(n)).sort()).toEqual(["Book Club (club-2)", "Book club (club)", "Northern Europe expansion 2027", "NovaP\u0430y (cyr)"]);
  });

  it("takes somebody out of hundreds of spaces in one go, without holding up everybody else", () => {
    const db = cf.store.db;
    for (let i = 0; i < 300; i++) addUser(cf, `u${i}`, `U${i}`);
    db.exec("BEGIN");
    for (let i = 0; i < 300; i++) { const s = createSharedSpace(cf, { path: `s${i}`, owner: "sarah" }); cf.store.setMember(s.id, "rob", "editor"); cf.store.setMember(s.id, `u${i}`, "reader"); }
    db.exec("COMMIT");
    const t = Date.now();
    expect(inviteToSpaces(cf, "sarah", "new@example.com", Array.from({ length: 300 }, (_, i) => `s${i}`))).toHaveLength(300);
    expect(takeOutOfSpaces(cf, "sarah", "rob@example.com").out).toHaveLength(301);
    expect(Date.now() - t).toBeLessThan(3000);
  });
});
