// Talks to core's /api/v1 with the session cookie; changes carry the CSRF token from /me.
export type Kind = "rule" | "preference" | "fact" | "decision" | "status" | "handoff";
/** Documents can be opened but not added, searched or read by AI tools: why, in words, with the product's own way on. */
export interface Closed { message: string; details?: { upgrade_to?: string; /** The same in two words, for a menu. */ note?: string; /** Where to do something about it; null: nothing to do here. */ link?: { to: string; label: string } | null } }
export interface Me { user: string; label: string; email: string | null; csrf: string; counts: { memories: number; review: number; duplicates: number; setup?: number; skills?: number;
    waiting?: { rules: number; memories: number; moves: number; skills: number; sources: number };
    /** What waits for an answer, one for each question. */
    decisions?: number; documents?: number; chats?: number };
  invitations?: Invitation[];
  /** The space the Documents tab opens. */
  documents_in?: string | null;
  /** What a product adds about who can read a shared space's documents. */
  documents_note?: string;
  /** Why they can't add documents just now (a plan). */
  documents_closed?: Closed | null;
  /** The newest moment an AI tool read this person's context, and how many are connected. */
  last_read?: { name: string; at: string } | null; tools?: number;
  /** The rules this person suggested that wait for somebody else. `text`: when it is one. */
  suggested?: { count: number; text: string | null; space: string | null; owners: string[] };
  /** What others answered to what this person suggested, until they have read it. */
  answers?: { id: string; by: string; said: "accepted" | "preference" | "dismissed"; kind: Kind; text: string; detail: string | null; space: string }[];
  /** Whether this person brought something in from another AI, or a file. */
  brought?: boolean;
  /** What a product has to say on Home before anything else (HostedOptions.appNoticesFor). */
  notices?: { id: string; text: string; link?: { to: string; label: string }; tone?: "info" | "error"; /** Can be put away. */ once?: boolean }[];
  spaces: { path: string; name?: string; writable: boolean; description: string; personal: boolean }[]; features: string[]; links: { href: string; label: string }[]; admin: boolean;
  /** The plan in a few words, from a product that has plans ("Team, 3 of 5 seats used"). */
  plan?: string }
export interface Invitation { space: string; name: string; role: "owner" | "editor" | "reader"; invited_by: string }
export interface MemoryItem { id: string; kind: Kind; text: string; detail: string | null; space: string; state: "proposed" | "confirmed";
  writable: boolean; about: { id: string; label: string; me: boolean }[]; from: string; created_at: string; updated_at: string;
  /** Not in force yet: whether this person can accept it. */
  yours_to_accept?: boolean;
  /** Where an AI tool asked to move it, and the question on Needs you; this person decides. */
  move_to?: string; move_ask?: string; /** The tool that asked. */ move_by?: string | null }
/** The way back from what was just done (src/hosted/back.ts): end the new one, or bring the earlier one back in place of `over`. */
export type Undo = { end: string } | { back: string; over?: string; seen: string };
/** What bringing a memory back would do: what `ends`, who else would see it (`more`, in `to`), whether it only `waits`, for this
 *  person (`yours`) or one of `owners`, and what a rule is for then, when that is something else than now (`applies`). */
export interface Back { ends: { id: string; text: string }[]; more: People; to: string; waits: boolean; yours: boolean; owners: string[]; applies?: string[]; withdraws?: true; seen: string }
/** The one with the same words that is there already, or that `by` (null: this person) suggested and `owners` can accept. */
export interface Same { id: string; by: string | null; owners: string[] }
export type Brought = Back & { id: string; state: "proposed" | "confirmed"; undo?: Undo };
export interface MemoryVersion { id: string; kind: Kind; text: string; detail: string | null; from: string; space: string; created_at: string; ended_at: string | null; in_force: boolean; back?: Back; /** Why it can't come back. */ why?: string; same?: Same }
export interface MemoryHistory { versions: MemoryVersion[]; /** What counts now, when this one was replaced. */ newer: { id: string; text: string } | null }
/** One line of what AI tools read first. */
export interface BriefLine { id: string; kind: Kind; text: string; space: string; about: string | null }
export interface Brief { markdown: string; focus: { id: string; type: string; label: string } | null; sections: Record<"rules" | "you" | "now" | "more", BriefLine[]>; omitted: number }
export interface EntityItem { id: string; label: string; type: string; space: string; aliases: string[]; description: string | null; memories: number; writable: boolean }
export interface MemoryDuplicate { similarity: number; items: { id: string; kind: string; text: string; space: string; about: string; updated_at: string }[] }
/** `widens`: more people see the first than the second. */
export interface Duplicate { reason: string; widens: boolean; items: { id: string; label: string; type: string; space: string; aliases: string[]; memories: number; links: number }[] }
/** Moves an AI tool asked for in one go: one question. `by`: whose tool, when it isn't this person's. `seen` goes back with the answer. */
export interface MoveAsk { id: string; to: string; by: string | null; /** The tool's name; null for one asked before it was kept. */ tool: string | null; more: People; fewer: People; invited: number; rules: MoveSpace["rules"]; one_way: number; tools_lose: string[]; seen: string; items: (MoveThing & { move: string; from: string })[] }
/** What moving some things to each space would mean (POST /move/preview, src/hosted/moving.ts); `seen` goes back with the move. */
export interface People { count: number; names: string[] }
export interface Stay { id: string; text: string; why: string }
export interface MoveSpace { path: string; name: string; moves: number; here: number; memories: number; memories_here: number; subjects: string[]; sees: People; more: People; fewer: People; writers: People; invited: number;
  rules: { in_force: number; wait: number; owners: string[]; yours: boolean }; tools_lose: string[]; one_way: number; stay: number; stays: Stay[]; seen: string }
export interface MoveOffer { ids: string[]; what: "subject" | "memories"; label: string; type: string; texts: string[]; ticked: boolean }
export interface MoveThing { id: string; what: "memory" | "subject" | "link"; text: string; detail: string | null; aliases: string[]; saved: { name: string; value: string }[] }
export interface MoveLook { ids: string[]; memories: number; others: number; items: MoveThing[]; from: { path: string; others: number }[]; offers: MoveOffer[]; spaces: MoveSpace[] }
export interface MoveUndo { ids: string[]; move_to: string; seen: string; restore: string[] }
export interface Moved { to: string; moved: number; memories: number; names: string[]; wait: number; owners: string[]; yours: boolean; stay: number; stays: Stay[]; undo: MoveUndo[] }
/** The body of a 409: why nothing moved, and who (`accepted`: the owners who put the rules in force). */
export interface NotMoved { reason: "changed" | "already" | "gone" | "accepted" | "refused"; by: string[] }
export interface BulkResult { matched: number; moved: { done: number; proposed: number }; retagged: number; skipped: { count: number; by_code: Record<string, number>; reasons?: string[] }; review_group?: string }
export interface ReviewCitation { document: { id: string; title: string; url: string | null; space: string; source_kind: string } | null; anchor: string | null;
  passage: string | null; heading_path: string[]; status: "current" | "moved" | "changed" | "deleted" }
/** A confirmed memory whose cited passage changed or went in a later sync (Knowledge Library §9.5). */
export interface SourceChangedItem { id: string; kind: string; text: string; space: string; about: string | null; writable: boolean;
  citation: { document: { id: string; title: string; url: string | null; space: string; source_kind: string } | null; status: "changed" | "deleted";
    cited_anchor: string | null; anchor: string | null; heading_path: string[]; passage: string | null; quote: string | null } }
export interface ReviewItem { id: string; kind: string; text: string; detail?: string | null; space: string; by: string; at: string;
  about?: string | null; citation?: ReviewCitation; possible_duplicate?: { id: string; text: string } | null; widening?: boolean;
  /** When the same words were in force before, and whether as an earlier version of what it replaces. */
  before?: { ended_at: string; version: boolean } | null;
  /** Somebody else suggested it, who will hear the answer. */
  theirs?: boolean;
  /** What accepting it ends. */
  replaces?: { id: string; text: string }[];
  /** When it ends by itself. */
  until?: string | null;
  /** What the page showed, to send back with the answer. */
  seen: string }
export interface SkillWaiting { skill: string; name: string; version: number; space: string; by: string; /** Nothing of it was accepted before. */ first?: boolean; warnings: string[]; note: string | null; at: string }
export interface SkillListItem { id: string; name: string; description: string; space: string; writable: boolean; can_confirm: boolean;
  confirmed: { version: number; by: string; at: string } | null; pending: { version: number; at: string; by: string; warnings: string[] }[]; updated_at: string }
export interface SkillDetail { skill: { id: string; name: string; description: string; space: string; writable: boolean; can_confirm: boolean };
  shown: { version: number; state: string }; files: { path: string; bytes: number; media_type: string; executable?: boolean; text: string | null }[];
  versions: { version: number; state: string; hash: string; at: string; by: string; note: string | null; warnings: string[]; confirmed_by: { by: string; at: string } | null }[] }
export interface SkillReview { skill: { id: string; name: string; description: string; space: string };
  version: { version: number; state: string; hash: string; note: string | null; created_at: string; base_version: number | null; by: string };
  against: { version: number; hash: string } | null; stale_base: boolean; can_confirm: boolean;
  files: { path: string; status: "added" | "removed" | "changed" | "unchanged"; binary: boolean; executable?: boolean; too_large?: boolean;
           old?: { bytes: number; sha256: string }; new?: { bytes: number; sha256: string }; hunks?: { old_start: number; new_start: number; lines: { op: " " | "-" | "+"; text: string }[] }[] }[];
  frontmatter: { key: string; old: string | null; new: string | null; permission: boolean }[];
  warnings: { code: string; path?: string; line?: number; message: string }[] }
export interface GraphData { nodes: { id: string; label: string; type: string; space: string; me: boolean; memories: { id: string; kind: string; text: string; proposed: boolean }[]; outside?: boolean }[];
  edges: { id: string; source: string; target: string; type: string; implicit?: boolean }[]; spaces: string[]; truncated: boolean; space?: string }

let csrf = "";
export class ApiError extends Error { constructor(message: string, readonly status: number, readonly data: unknown = undefined) { super(message); } }

export const OFFLINE = "We couldn't reach Context Federation. Check your connection and try again.";
/** fetch, with plain words when the server can't be reached (status 0). */
const reach = (path: string, init: RequestInit) => fetch(`/api/v1${path}`, { credentials: "same-origin", ...init }).catch(() => { throw new ApiError(OFFLINE, 0); });

async function call<T>(path: string, init: { method?: string; body?: unknown; timeout?: number } = {}): Promise<T> {
  const r = await reach(path, { method: init.method ?? "GET", ...(init.timeout ? { signal: AbortSignal.timeout(init.timeout) } : {}),
    headers: { ...(init.body !== undefined ? { "content-type": "application/json" } : {}), ...(init.method && init.method !== "GET" ? { "x-csrf-token": csrf } : {}) },
    body: init.body === undefined ? undefined : JSON.stringify(init.body) });
  if (r.status === 401) { location.href = `/login?return=${encodeURIComponent(location.pathname + location.search)}`; throw new ApiError("Signed out", 401); }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new ApiError((data as { message?: string }).message ?? "Something went wrong. Try again.", r.status, data);
  return data as T;
}

/** Uploads a file as the request body (export imports). */
async function upload<T>(path: string, file: Blob): Promise<T> {
  const r = await reach(path, { method: "POST", headers: { "content-type": "application/octet-stream", "x-csrf-token": csrf }, body: file });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new ApiError((data as { message?: string }).message ?? "The upload didn't work. Try again.", r.status);
  return data as T;
}

/** Sends a file as the request body with PUT (knowledge uploads: streamed by the server, never held whole). */
async function putFile<T>(path: string, file: Blob): Promise<T> {
  const r = await reach(path, { method: "PUT", headers: { "content-type": "application/octet-stream", "x-csrf-token": csrf }, body: file });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new ApiError((data as { message?: string }).message ?? "The upload didn't work. Try again.", r.status);
  return data as T;
}

export interface KnowledgeDoc { id: string; title: string; item_id: string; mime: string; space: string; chars: number; chunk_count: number; truncated: boolean;
  redactions: number; author: string | null; updated_at: string; source_kind: string }
export interface KnowledgeHit { citation: string; document: { id: string; title: string; space: string }; chunk: { anchor: string; heading_path: string[]; text: string } }
export interface RunSummary { started_at: string; finished_at: string; full_listing: boolean; outcome: "ok" | "partial" | "failed";
  counts: { added: number; updated: number; unchanged: number; removed: number; failed: number; skipped: number }; errors: { code: string; message: string }[] }
export interface KnowledgeSourceItem { id: string; kind: string; name: string; summary: string; state: "active" | "paused" | "error" | "disabled"; documents: number; running: boolean;
  can_manage: boolean; schedule: { every_minutes: number } | { manual: true }; last_ok_at: string | null; last_run: RunSummary | null; next_run_at: string | null;
  credential: null | { account: string; scopes: string[]; owner: string }; config: Record<string, unknown>; propose: "off" | "manual" | "on_change" }
export interface SourcesData { enabled: boolean; visible: boolean; message?: string; can_manage?: boolean; owners?: string[]; members?: number; space?: string; schedules?: number[]; server_proposals?: boolean;
  kinds: { kind: string; label: string; credential: null | { required: boolean; scopes: string[]; hint: string } }[]; sources: KnowledgeSourceItem[] }
export interface KnowledgeChunk { anchor: string; heading_path: string[]; hash: string; tokens: number; text: string; page?: number }

export interface SessionInfo {
  id: string; title: string | null; summary?: string | null; created_at: string; updated_at: string; space: string;
  source: { tool: string; native_id: string; surface?: string; tool_version?: string };
  workspace?: { cwd?: string; dirs?: string[]; repo?: string; branch?: string; commit?: string } | null;
  models?: string[]; counts?: { user_turns?: number; assistant_turns?: number; tool_calls?: number };
  usage?: { input_tokens?: number; output_tokens?: number }; devices?: { id: string; label: string; last_seen: string }[];
  levels?: { transcript: boolean; native_archive: boolean }; privacy?: { redactions: number };
  resume?: { native: { command: string; cwd: string | null; restorable: boolean } | null; handoff: boolean };
}
export interface SessionEntry { id: string; at: string; role: string; parts: { type: string; text?: string; name?: string; arguments?: unknown; output?: unknown; is_error?: boolean; data?: { summary?: string } }[] }
export interface LibDevice { id: string; label: string; os: string | null; spaces: string[]; created_at: string; last_seen: string | null;
  /** The Claude Code key of the same computer, when they were set up together. */
  computer: string | null }

export const api = {
  upload,
  putFile,
  me: async () => { const m = await call<Me>("/me"); csrf = m.csrf; return m; },
  brief: (focus?: string) => call<Brief>(`/brief${focus ? `?focus=${encodeURIComponent(focus)}` : ""}`),
  lookAtMove: (ids: string[], offer = false) => call<MoveLook>("/move/preview", { method: "POST", body: { ids, offer } }),
  /** Moves at once, as the person who was shown who will see it; 409 (NotMoved) when that changed meanwhile. The sheet
   *  stays open while it runs, so it gives up at some point. */
  move: (b: { ids: string[]; move_to: string; seen: string; restore?: string[] }) => call<Moved>("/bulk", { method: "POST", body: { ...b, confirm: true }, timeout: 30_000 }),
  bulk: (b: { ids: string[]; add_about?: string[]; remove_about?: string[] }) => call<BulkResult>("/bulk", { method: "POST", body: b }),
  context: (p: { q?: string; kind?: string; space?: string; about?: string; old?: string; id?: string; brought?: string } = {}) =>
    call<{ memories: MemoryItem[]; entities: EntityItem[] }>(`/context?${new URLSearchParams(Object.entries(p).filter(([, v]) => v) as [string, string][])}`),
  graph: (space?: string) => call<GraphData>(`/graph${space ? `?space=${encodeURIComponent(space)}` : ""}`),
  add: (b: { kind: Kind; text: string; space?: string; about?: string[] }) => call<{ id: string; state: "proposed" | "confirmed" | null }>("/memories", { method: "POST", body: b }),
  split: (id: string, parts: { text: string; kind: Kind; about: string[] }[]) => call<{ ids: string[] }>(`/memories/${encodeURIComponent(id)}/split`, { method: "POST", body: { parts } }),
  history: (id: string) => call<MemoryHistory>(`/memories/${encodeURIComponent(id)}/history`),
  edit: (id: string, b: { text?: string; detail?: string; kind?: Kind; about?: string[] }) => call<{ id: string; state?: "proposed" | "confirmed" | null; undo?: Undo }>(`/memories/${encodeURIComponent(id)}`, { method: "PATCH", body: b }),
  end: (id: string) => call<{ ok: true; undo?: Undo }>(`/items/${encodeURIComponent(id)}/end`, { method: "POST" }),
  /** Brings a memory back, for what the page showed (`seen`). `over`: the one it takes the place of. 409: nothing happened. */
  reopen: (id: string, seen: string, over?: string) => call<Brought>(`/memories/${encodeURIComponent(id)}/reopen`, { method: "POST", body: { seen, over } }),
  /** Several at once, and all of them back as they were. */
  endSeveral: (ids: string[]) => call<{ ended: string[]; left: { count: number; reasons: string[] } }>("/items/end", { method: "POST", body: { ids } }),
  putBack: (ids: string[]) => call<{ back: number }>("/items/back", { method: "POST", body: { ids } }),
  undo: (u: Undo): Promise<unknown> => ("end" in u ? api.end(u.end) : api.reopen(u.back, u.seen, u.over)),
  remove: (id: string) => call<{ ok: true }>(`/items/${encodeURIComponent(id)}`, { method: "DELETE" }),
  review: () => call<{ proposed: ReviewItem[]; moves: MoveAsk[]; skills?: SkillWaiting[]; source_changed?: SourceChangedItem[] }>("/review"),
  /** One memory that waits for this person, as Needs you shows it. */
  suggestion: (id: string) => call<{ proposed: ReviewItem[] }>(`/review?id=${encodeURIComponent(id)}`).then((r) => r.proposed[0] ?? null),
  stillTrue: (id: string) => call<{ ok: boolean }>(`/review/source-changed/${encodeURIComponent(id)}`, { method: "POST", body: { action: "still_true" } }),
  /** An answer to something that waits: `seen` says what the page showed. 409 when that changed meanwhile: nothing happened. */
  decide: (x: { id: string; seen: string }, action: "confirm" | "reject" | "as_preference" | "keep_existing", more: { text?: string; detail?: string; existing?: string; except?: string[] } = {}) =>
    call<{ ok: boolean; id?: string | null; moved?: Moved }>(`/review/${encodeURIComponent(x.id)}`, { method: "POST", body: { action, seen: x.seen, ...more } }),
  /** Right after accepting: it waits again. */
  undoAccept: (id: string) => call<{ ok: boolean }>(`/review/${encodeURIComponent(id)}`, { method: "POST", body: { action: "undo" } }),
  decideDocument: (doc: string, action: "confirm" | "reject", items: { id: string; seen: string }[]) =>
    call<{ ok: boolean; count: number }>(`/review/documents/${encodeURIComponent(doc)}`, { method: "POST", body: { action, items: items.map(({ id, seen }) => ({ id, seen })) } }),
  skills: () => call<{ skills: SkillListItem[] }>("/skills"),
  skill: (id: string) => call<SkillDetail>(`/skills/${encodeURIComponent(id)}`),
  skillVersion: (id: string, v: number) => call<SkillReview>(`/skills/${encodeURIComponent(id)}/versions/${v}`),
  duplicates: () => call<{ suggestions: Duplicate[]; memories: MemoryDuplicate[]; more?: boolean }>("/duplicates"),
  keepMemory: (keep: string, drop: string) => call<{ ok: true }>("/duplicates", { method: "POST", body: { action: "keep_memory", keep, drop } }),
  merge: (keep: string, drop: string, share = false) => call<{ moved: number }>("/duplicates", { method: "POST", body: { action: "merge", keep, drop, share } }),
  notDuplicate: (keep: string, drop: string) => call<{ ok: true }>("/duplicates", { method: "POST", body: { action: "dismiss", keep, drop } }),
  askAgain: (keep: string, drop: string) => call<{ ok: true }>("/duplicates", { method: "POST", body: { action: "ask_again", keep, drop } }),
  get: <T,>(path: string) => call<T>(path),
  post: <T,>(path: string, body?: unknown) => call<T>(path, { method: "POST", body: body ?? {} }),
  put: <T,>(path: string, body?: unknown) => call<T>(path, { method: "PUT", body: body ?? {} }),
  patch: <T,>(path: string, body?: unknown) => call<T>(path, { method: "PATCH", body: body ?? {} }),
  del: <T,>(path: string) => call<T>(path, { method: "DELETE" }),
  csrf: () => csrf,
};

export const KINDS: { id: Kind; one: string; many: string; hint: string }[] = [
  { id: "rule", one: "Rule", many: "Rules", hint: "An instruction your AI tools follow" },
  { id: "preference", one: "Preference", many: "Preferences", hint: "Something you like or prefer" },
  { id: "fact", one: "Fact", many: "Facts", hint: "Something true about you or your world" },
  { id: "decision", one: "Decision", many: "Decisions", hint: "A choice that was made, and why" },
  { id: "status", one: "Status", many: "Status", hint: "Where something stands now" },
  { id: "handoff", one: "Next step", many: "Next steps", hint: "What to pick up next time" },
];
export const kindName = (k: string) => KINDS.find((x) => x.id === k)?.one ?? k;

/** A connected AI tool. `saves_to` is null when that place is gone; `untracked`: made before the server kept last_read. */
export interface Connection { id: string; name: string; site: string; granted: string[]; saves_to: string | null; since: string; family: "claude" | "claude-code" | "chatgpt" | "codex" | "cursor" | "other";
  last_read: string | null; last_save: string | null; untracked: boolean }
/** A space a tool can be given. `comes_with`: the spaces that bring it along; a restricted one is never brought along. */
export interface ToolSpace { path: string; /** In words. */ name: string; description: string; writable: boolean; restricted: boolean; comes_with: string[];
  /** Someone else is in it: they see what is saved there, and may have written rules. */
  others: boolean }
/** `no_more`: why this person can't connect another one (a plan's limit), in words for them. */
export interface ConnectionsData { no_more: string | null; mcpUrl: string; useLine: string; spaces: ToolSpace[]; connections: Connection[] }
/** A row of the Spaces page (GET /spaces). `people`: the others in it, the first three by name. */
export interface SpaceInfo { path: string; name: string; description: string; personal: boolean; restricted: boolean; writable: boolean; role: SpaceRole; inherited: boolean;
  people: { count: number; names: string[] }; invited: number; needs_you: number }
/** `no_more`: why this person can't make another shared space (a plan's limit), in words for them. */
export interface SpacesData { spaces: SpaceInfo[]; invitations: { space: string; name: string; role: SpaceRole; invited_by: string }[]; no_more: string | null }
export type SpaceRole = "reader" | "editor" | "owner";
export interface HookKey { id: string; label: string; created_at: string; last_used: string | null; spaces: string[] }
export interface PlanInfo { plan: { id: string; label: string; price?: string; commercialUse: boolean }; status: string; usage: { label: string; used: number; max: number | null; unit?: string }[];
  plans?: { id: string; label: string; price: string; features: string[]; current: boolean; purchasable: boolean }[];
  subscription?: { /** The plan it pays for, also while that plan rests because a payment failed. */ label?: string; renews_at: string | null; ends_at: string | null; seats: number | null; amount: number | null; currency: string | null; tax_included: boolean | null; discount?: boolean } | null;
  billing: { upgrades: { id: string; label: string }[]; canManage: boolean } | null; admin: string | null;
  /** Someone else's Team plan covers you: their name. */
  covered_by?: string | null;
  /** Something that doesn't work just now, in a full sentence. */
  notice?: string | null; /** Where to do something about it. */ notice_link?: { to: string; label: string } | null }
/** The people on the page "Plan and people" (GET /team), for a plan with seats: those with a seat, and those in the spaces this person owns.
 *  `seat`: "unpaid" when there are more people with a seat than seats paid for. `label`: null while they haven't joined anything. */
export interface TeamPerson { label: string | null; email: string | null; seat: "yes" | "unpaid" | null; spaces: { path: string; name: string; waiting: boolean; /** What they are invited to be, and by whom when it wasn't you. */ role?: SpaceRole; invited_by?: string }[] }
export interface OwnTeam { role: "owner"; /** A payment is missing: the list is only to read. */ paused?: boolean; seats: number; used: number; /** The fewest seats one can pay for. */ least: number; seat_price: string; seat_gives: string;
  spaces: { path: string; name: string; comes_with: string | null }[]; people: TeamPerson[] }
export type TeamInfo = OwnTeam | { role: "member"; owner: string } | { role: null };
/** What a change costs, before it is made (GET /plan/quote). Sent back with the change: another amount by then is asked about again. */
export interface Quote { at: number; /** Cents; below zero it is credit for the next payments. */ now: number; /** The part of `now` for earlier changes that were never charged. */ earlier?: number; monthly: number; currency: string; tax_included: boolean | null; /** There is a discount: `monthly` is before it. */ discount?: boolean; next: string | null; /** The plan was ended: when it stops. */ ends?: string | null; seats: number | null; plan: string }
export interface AdminData { summary: { users: number; newThisWeek: number; items: number; tools: number };
  users: { id: string; label: string; email: string | null; since: string; items: number; tools: number; plan?: string; status?: string; billing?: boolean }[];
  plans?: { id: string; label: string }[]; problems: { at: string; client_id: string; reason: string }[];
  invites?: { email: string; invited_by: string; created_at: string; accepted_at: string | null }[] }
export interface HealthData { hours: { hour: string; requests: number; errors: number; tools: number; toolErrors: number }[];
  routes: { name: string; count: number; errors: number; avg_ms: number; max_ms: number }[]; tools: HealthData["routes"];
  signins: number; signups: number; schema: Record<string, number>; uptime_s: number; node: string }

/** Something that brings documents into a space. `current`: its last sync worked and is recent enough. */
export interface OverviewSource { id: string; name: string; space: string; state: "active" | "paused" | "error" | "disabled"; running: boolean; current: boolean; last_ok_at: string | null;
  last_run: { finished_at: string; outcome: "ok" | "partial" | "failed"; errors: { code: string; message: string }[] } | null }
export interface TimelineEvent { at: string; type: "added" | "changed" | "suggested" | "ended" | "back";
  record: { kind: "memory" | "entity" | "link"; id: string; text: string; type: string; space: string; about?: string; current: boolean }; by: string; replaces?: { id: string; text: string };
  /** This person can bring it back; `ask`: something else happens with it, so its panel says that first. */
  back?: { seen: string; ask: boolean; suggest: boolean };
  /** A suggestion that waits; one that ended and never counted; the same words, suggested again already. */
  waits?: { you: boolean; owners: string[] }; unaccepted?: true; again?: Same & { you: boolean } }
/** Someone in a space. `role`: what they can do, wherever it comes from; `direct`: what was set here, which can be less. `through`: the space around it that lets them in as well. Email and `also_in` (spaces inside where they have a place of their own): owners only. */
export interface SpaceMember { user: string; label: string; role: SpaceRole; direct: SpaceRole | null; you: boolean; inherited: boolean; through: { name: string; role: SpaceRole } | null; email?: string | null; also_in?: string[] }
/** `parent`: the path of the space around it, when they can see that; `outer`: what it is called. `tools`: how many of their AI tools read this space. */
export interface SpaceOverview {
  space: { path: string; name: string; /** As its owner typed it. */ typed: string; description: string; personal: boolean; restricted: boolean; parent: string | null; outer: string | null; created_at: string };
  you: { role: SpaceRole; can_edit: boolean; can_write: boolean };
  members: SpaceMember[]; invites: { email: string; role: SpaceRole; /** When it wasn't you. */ invited_by?: string }[]; sub_spaces: { path: string; name: string; description: string; restricted: boolean }[]; tools: number;
  standing: { id: string; kind: Kind; text: string; about: { id: string; label: string } | null; by: string; updated_at: string; stale: boolean }[];
  things: { id: string; label: string; type: string; memories: number; stale: boolean }[];
  review: { items: { id: string; what: "proposal" | "move" | "skill"; text: string; kind: string; space: string; at: string; from_document: boolean; version?: number }[]; total: number };
  knowledge: { available: false; message: string; details?: { upgrade_to?: string } } | { available: true; closed: Closed | null; documents: number; updated_at: string | null; writable: boolean;
    sources: null | { enabled: boolean; items: OverviewSource[] } };
  skills: { id: string; name: string; confirmed: { version: number; by: string } | null; pending: number[] }[];
  counts: { entities: number; memories: number; records: number };
}

/** A personal item that looks as if it belongs in a shared space (GET /spaces/:path/move-suggestions). */
export interface MoveSuggestion { id: string; record: "entity" | "memory"; type: string; text: string; space: string; reason: string; /** Only mentions the name. */ weak: boolean; updated_at: string }
