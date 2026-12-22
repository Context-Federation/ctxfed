import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { CF } from "../src/cf.js";
import { addUser, setPassword } from "../src/hosted/accounts.js";
import { importPaste, PASTE_PROMPT, parsePaste } from "../src/hosted/paste.js";
import { createHostedApp } from "../src/hosted/server.js";
import type { Memory } from "../src/types.js";

const answer = {
  entities: [
    { handle: "e1", type: "organization", label: "NovaPay", description: "Where I work" },
    { handle: "e2", type: "person", label: "Alex" },
    { handle: "e3", type: "company", label: "Acme" },          // a synonym the importer maps
  ],
  memories: [
    { kind: "preference", text: "Prefers concise answers with code first.", about: ["me"] },
    { kind: "fact", text: "Works at NovaPay as a backend engineer.", about: ["me", "e1"] },
    { kind: "fact", text: "Partner is Alex.", about: ["me", "e2"] },
    { kind: "rule", text: "Always answer in British English.", about: ["me"] },
    { kind: "decision", text: "Chose Postgres for the ledger.", about: ["e1"], detail: "Needs transactions." },
    { kind: "fact", text: "My AWS key is AKIAIOSFODNN7EXAMPLE wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", about: ["me"] },
    { kind: "nonsense", text: "dropped" },
  ],
  links: [{ from: "me", type: "works_at", to: "e1" }],
};
const all = (cf: CF) => cf.store.memories(cf.store.spaces().map((s) => s.id));

describe("pasting context from another AI", () => {
  it("finds the JSON in chatty answers and checks it", () => {
    const chatty = `Sure! Here's everything I know:\n\n\`\`\`json\n${JSON.stringify(answer, null, 2)}\n\`\`\`\n\nLet me know if you want changes.`;
    const p = parsePaste(chatty);
    expect(p.entities).toHaveLength(3);
    expect(p.memories).toHaveLength(6);
    expect(p.warnings[0]).toMatch(/1 memories were skipped/);
    expect(parsePaste(`blah ${JSON.stringify(answer)} blah`).memories).toHaveLength(6);
    expect(() => parsePaste("I don't remember anything about you.")).toThrow(/No JSON/);
    expect(() => parsePaste("{ not json }")).toThrow(/doesn't parse/);
    // Repairs what AIs often get wrong: curly quotes, comments, trailing commas.
    const sloppy = `{
      // what I know
      “memories”: [ { “kind”: “fact”, “text”: “Lives in Stockholm.”, “about”: [“me”], }, ],  /* end */
    }`;
    expect(parsePaste(sloppy).memories[0].text).toBe("Lives in Stockholm.");
    expect(parsePaste('{"memories":[{"kind":"fact","text":"A URL https://x.example//path stays"}]}').memories[0].text).toContain("//path");
    expect(() => parsePaste('{"memories": [{"kind": "fact", "text": "cut')).toThrow(/cut off/);
    expect(() => parsePaste('{"hello": 1}')).toThrow(/no memories/);
    expect(PASTE_PROMPT).not.toContain("—");
  });

  it("reads ChatGPT's rendered copy (HTML-entity indentation, a backslash per line, Markdown escapes)", () => {
    // What copying a ChatGPT answer that isn't in a code block gives you.
    const rendered = JSON.stringify({ memories: [{ kind: "fact", text: "Indexes users by user_id.", about: ["me"] }] }, null, 2)
      .replace(/_/g, "\\_")
      .split("\n").map((l) => l.replace(/^( +)/, (sp) => "&#x20;" + sp.slice(1))).join("\\\n");
    expect(rendered).toContain("&#x20;");
    expect(rendered).toContain("\\\n");
    const p = parsePaste(rendered);
    expect(p.memories[0].text).toBe("Indexes users by user_id.");
    expect(PASTE_PROMPT).toContain("inside a single code block");
  });

  it("saves through remember: me and handles mapped, rules proposed, secrets refused, links made; pasting again merges", async () => {
    const cf = new CF();
    addUser(cf, "sam", "Sam");
    const r = await importPaste(cf, "sam", parsePaste(JSON.stringify(answer)), "ChatGPT");
    expect(r.created).toEqual({ entities: 3, memories: 5, links: 1 });
    expect(r.proposed_rules).toBe(1);
    expect(r.skipped.some((s) => /secret|credential|key/i.test(s.reason))).toBe(true);
    const mems = all(cf);
    const me = cf.store.user("sam")!.me;
    const novapay = cf.store.entities(cf.store.spaces().map((s) => s.id)).find((e) => e.label === "NovaPay")!;
    expect(mems.find((m) => m.text.startsWith("Works at"))!.about.sort()).toEqual([me, novapay.id].sort());
    expect(mems.find((m) => m.kind === "rule")!.state).toBe("proposed");
    expect(mems[0].provenance.sources[0]).toMatchObject({ kind: "import", note: "pasted from ChatGPT" });
    expect(cf.store.entities(cf.store.spaces().map((s) => s.id)).find((e) => e.label === "Acme")!.type).toBe("organization");

    const again = await importPaste(cf, "sam", parsePaste(JSON.stringify(answer)), "ChatGPT");
    expect(again.created.memories).toBe(0);
    expect(all(cf)).toHaveLength(5);
  });

  it("combines answers that come in several parts", () => {
    const part1 = { entities: [{ handle: "e1", type: "organization", label: "NovaPay" }], memories: [{ kind: "fact", text: "Works at NovaPay.", about: ["me", "e1"] }] };
    const part2 = { memories: [{ kind: "preference", text: "Likes tea.", about: ["me"] }, { kind: "fact", text: "NovaPay is in Stockholm.", about: ["e1"] }],
                    links: [{ from: "me", type: "works_at", to: "e1" }] };
    // Claude style: prose and two code blocks.
    const claude = `Here's part 1:\n\n\`\`\`json\n${JSON.stringify(part1, null, 2)}\n\`\`\`\n\nAnd part 2:\n\n\`\`\`json\n${JSON.stringify(part2, null, 2)}\n\`\`\``;
    const p = parsePaste(claude);
    expect(p.memories.map((m) => m.text)).toEqual(["Works at NovaPay.", "Likes tea.", "NovaPay is in Stockholm."]);
    expect(p.memories[2].about).toEqual(["e1"]);                // a handle from part 1 still resolves in part 2
    expect(p.links).toHaveLength(1);
    expect(p.warnings).toEqual([]);
    // No fences, two objects one after the other; braces inside strings don't confuse it.
    const bare = `${JSON.stringify({ memories: [{ kind: "fact", text: "Uses {curly} braces." }] })}\n${JSON.stringify(part2)}`;
    expect(parsePaste(bare).memories.map((m) => m.text)).toEqual(["Uses {curly} braces.", "Likes tea.", "NovaPay is in Stockholm."]);
    // One broken part and a cut-off end are reported, the rest still imports.
    const messy = `${JSON.stringify(part1)}\n{ this is not json }\n{"memories": [{"kind": "fact", "text": "cut`;
    const m = parsePaste(messy);
    expect(m.memories).toHaveLength(1);
    expect(m.warnings.join(" ")).toMatch(/1 of 2 parts couldn't be read.*cut off/);
  });

  it("keeps several statuses about one project as facts instead of letting each end the previous", async () => {
    const cf = new CF();
    addUser(cf, "hh", "Hh");
    const pasted = { entities: [{ handle: "e1", type: "organization", label: "Harbour Choir" }, { handle: "e2", type: "project", label: "lumen" }],
      memories: [
        { kind: "status", text: "Harbour Choir grew from one volunteer to eight in 2023.", about: ["e1"] },
        { kind: "status", text: "Harbour Choir rebuilt its social media in February 2023.", about: ["e1"] },
        { kind: "status", text: "Harbour Choir set up a partnership with the city library.", about: ["e1"] },
        { kind: "status", text: "lumen is moving to AWS EKS.", about: ["e2"] },             // the only status about lumen: stays a status
      ] };
    await importPaste(cf, "hh", parsePaste(JSON.stringify(pasted)));
    const mems = all(cf);
    expect(mems.filter((m) => m.valid_to)).toHaveLength(0);                                  // nothing ended by the import
    expect(mems.filter((m) => m.text.startsWith("Harbour")).every((m) => m.kind === "fact")).toBe(true);
    expect(mems.find((m) => m.text.startsWith("lumen"))!.kind).toBe("status");
  });

  it("treats an entity with your own name as you, not a second person", async () => {
    const cf = new CF();
    addUser(cf, "sc", "Sarah Chen");
    const pasted = { entities: [{ handle: "e1", type: "person", label: "Sarah Chen", description: "Software engineer." },
                                { handle: "e2", type: "organization", label: "Acme Audio" }],
                     memories: [{ kind: "fact", text: "Moved to Lisbon in 2018.", about: ["e1"] }],
                     links: [{ from: "e1", type: "works_at", to: "e2" }] };
    const r = await importPaste(cf, "sc", parsePaste(JSON.stringify(pasted)));
    expect(r.created).toEqual({ entities: 1, memories: 1, links: 1 });
    const ents = cf.store.entities(cf.store.spaces().map((s) => s.id));
    expect(ents.filter((e) => e.label === "Sarah Chen")).toHaveLength(1);           // only the real "me"
    const me = cf.store.user("sc")!.me;
    expect(all(cf)[0].about).toEqual([me]);
    expect(cf.store.links(cf.store.spaces().map((s) => s.id))[0].from).toBe(me);
  });

  it("handles more than one batch (handles stay valid across batches)", async () => {
    const cf = new CF();
    addUser(cf, "big", "Big");
    const entities = Array.from({ length: 130 }, (_, i) => ({ handle: `e${i}`, type: "project", label: `Project ${i}` }));
    const memories = Array.from({ length: 250 }, (_, i) => ({ kind: "fact", text: `Fact ${i} about project ${i % 130}.`, about: [`e${i % 130}`] }));
    const r = await importPaste(cf, "big", parsePaste(JSON.stringify({ entities, memories })));
    expect(r.created).toEqual({ entities: 130, memories: 250, links: 0 });
    const m = all(cf).find((x: Memory) => x.text === "Fact 249 about project 119.")!;
    expect(cf.store.get(m.about[0])).toMatchObject({ label: "Project 119" });
  });

  it("works from the Data page: copy prompt, paste, preview, save", async () => {
    const cf = new CF();
    addUser(cf, "sarah", "Sarah");
    setPassword(cf, "sarah", "correct horse battery staple");
    const server = createServer();
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    server.on("request", createHostedApp(cf, { baseUrl: new URL(base) }).app);
    const cookie = (await fetch(`${base}/login`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ user: "sarah", password: "correct horse battery staple", return: "/data" }).toString() })).headers.get("set-cookie")!.split(";")[0];
    const csrf = ((await (await fetch(`${base}/api/v1/me`, { headers: { cookie } })).json()) as { csrf: string }).csrf;
    const prompts = await (await fetch(`${base}/api/v1/data/prompts`, { headers: { cookie } })).json() as { paste: string };
    expect(prompts.paste).toContain("Context Federation");
    const post = (path: string, body?: unknown) => fetch(`${base}/api/v1${path}`, { method: "POST",
      headers: { "content-type": "application/json", "x-csrf-token": csrf, cookie }, body: JSON.stringify(body ?? {}) });

    const preview = await (await post("/data/paste", { tool: "Gemini", text: "```json\n" + JSON.stringify(answer) + "\n```" })).json() as
      { id: string; tool: string; memories: { kind: string; text: string }[] };
    expect(preview.tool).toBe("Gemini");
    expect(preview.memories.filter((m) => m.kind === "rule")).toHaveLength(1);
    expect(preview.memories.map((m) => m.text)).toContain("Partner is Alex.");
    expect(all(cf)).toHaveLength(0);                                   // nothing saved yet
    const saved = await (await post(`/data/apply/${preview.id}`)).json() as { message: string };
    expect(saved.message).toMatch(/Saved \d new memories and \d new people or projects from Gemini\. 1 rule waits for you to accept\. 1 skipped/);
    expect(all(cf)).toHaveLength(5);
    // A bad paste says what's wrong, so the box can show it next to the text.
    const bad = await post("/data/paste", { tool: "Gemini", text: '{ "memories": [ { "kind": "fact", "text": "half' });
    expect(bad.status).toBe(422);
    expect(((await bad.json()) as { message: string }).message).toContain("looks cut off");
    server.close();
  });
});
