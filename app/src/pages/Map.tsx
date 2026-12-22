import cytoscape, { type Core } from "cytoscape";
import { ChevronLeft, Maximize2, Minus, Plus, Search, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api, kindName, type GraphData } from "../api";
import { IconTip, KindMark, LoadError, spaceName } from "../components/ui";

const TYPES: Record<string, [string, string]> = { you: ["You", "--color-iris"], person: ["People", "--color-k-rule"], organization: ["Organisations", "--color-k-fact"],
  project: ["Projects", "--color-k-status"], repo: ["Repositories", "--color-k-status"], system: ["Tools and systems", "--color-graphite"],
  place: ["Places", "--color-k-handoff"], tool: ["Tools", "--color-graphite"], topic: ["Topics", "--color-k-decision"],
  concept: ["Topics", "--color-k-decision"], event: ["Events", "--color-k-handoff"], document: ["Documents", "--color-k-handoff"] };
type View = "groups" | "connections" | "list";
type GroupBy = "type" | "space";
type GNode = GraphData["nodes"][number];
const stored = (k: string, d: string) => { try { return localStorage.getItem(k) ?? d; } catch { return d; } };
const store = (k: string, v: string) => { try { localStorage.setItem(k, v); } catch { /* storage off */ } };
const fold = (s: string) => s.normalize("NFKD").replace(/\p{M}+/gu, "").toLowerCase();
const ORDER = ["you", "person", "project", "repo", "organization", "place", "tool", "system", "topic", "concept", "event", "document"];
const groupKey = (n: GNode, by: GroupBy) => (n.me ? "you" : by === "type" ? n.type : n.space);

/** Groups for the grouped map and the list: biggest groups first (You first), and inside each, the most connected first. */
function groupNodes(data: GraphData, by: GroupBy) {
  const degree = new Map<string, number>();
  for (const e of data.edges) { degree.set(e.source, (degree.get(e.source) ?? 0) + 1); degree.set(e.target, (degree.get(e.target) ?? 0) + 1); }
  const weight = (n: GNode) => n.memories.length * 2 + (degree.get(n.id) ?? 0);
  const map = new Map<string, GNode[]>();
  for (const n of data.nodes) { const k = groupKey(n, by); map.set(k, [...(map.get(k) ?? []), n]); }
  const label = (k: string) => (k === "you" ? "You" : by === "type" ? (TYPES[k] ?? [k])[0] : spaceName(k));
  return [...map.entries()]
    .map(([key, nodes]) => ({ key, label: label(key), nodes: nodes.sort((a, b) => weight(b) - weight(a) || a.label.localeCompare(b.label)), weight: nodes.reduce((s, n) => s + weight(n), 0) }))
    .sort((a, b) => (a.key === "you" ? -1 : b.key === "you" ? 1 : 0) || (by === "type" ? ORDER.indexOf(a.key) - ORDER.indexOf(b.key) : 0) || b.nodes.length - a.nodes.length || a.label.localeCompare(b.label));
}

/** Places each group as a small grid (in sorted order), and the groups side by side, wrapping into rows. */
function groupPositions(groups: ReturnType<typeof groupNodes>, aspect: number) {
  const pos = new Map<string, { x: number; y: number }>();
  const CW = 150, CH = 96, GAP = 90;
  // Wrap rows so the whole map has roughly the screen's shape (tall on a phone, wide on a laptop).
  const area = groups.reduce((a, g) => { const c = Math.max(1, Math.min(6, Math.ceil(Math.sqrt(g.nodes.length * 1.6)))); return a + (c * CW + GAP) * (Math.ceil(g.nodes.length / c) * CH + GAP); }, 0);
  const ROW = Math.max(2 * CW, Math.sqrt(area * aspect));
  let x = 0, y = 0, rowH = 0;
  for (const g of groups) {
    const cols = Math.max(1, Math.min(6, Math.ceil(Math.sqrt(g.nodes.length * 1.6))));
    const rows = Math.ceil(g.nodes.length / cols);
    const w = cols * CW, h = rows * CH;
    if (x > 0 && x + w > ROW) { x = 0; y += rowH + GAP; rowH = 0; }
    g.nodes.forEach((n, i) => pos.set(n.id, { x: x + (i % cols) * CW + CW / 2, y: y + Math.floor(i / cols) * CH + CH / 2 }));
    x += w + GAP; rowH = Math.max(rowH, h);
  }
  return pos;
}

const css = (v: string) => getComputedStyle(document.documentElement).getPropertyValue(v).trim() || "#888";

/**
 * Trackpad and mouse like a map or design tool: two-finger scroll pans, pinch (ctrl+wheel) zooms at the cursor,
 * a mouse wheel zooms. Wheel events are batched per animation frame so motion stays smooth.
 */
function smoothWheel(wrapper: HTMLElement, cy: Core) {
  let panX = 0, panY = 0, zoomBy = 0, at = { x: 0, y: 0 }, frame = 0;
  const flush = () => {
    frame = 0;
    if (panX || panY) cy.panBy({ x: -panX, y: -panY });
    if (zoomBy) {
      const level = Math.min(cy.maxZoom(), Math.max(cy.minZoom(), cy.zoom() * Math.exp(-zoomBy)));
      cy.zoom({ level, renderedPosition: at });
    }
    panX = panY = zoomBy = 0;
  };
  const onWheel = (e: WheelEvent) => {
    e.preventDefault(); e.stopPropagation();
    const rect = wrapper.getBoundingClientRect();
    at = { x: e.clientX - rect.left, y: e.clientY - rect.top };
    const lines = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? rect.height : 1;
    const dx = e.deltaX * lines, dy = e.deltaY * lines;
    // A mouse wheel sends big, whole-number vertical steps with no horizontal part; a trackpad sends small, fine deltas.
    const mouseWheel = e.deltaMode !== 0 || (dx === 0 && Math.abs(dy) >= 40 && Number.isInteger(dy));
    if (e.ctrlKey) zoomBy += dy * 0.012;                       // pinch on a trackpad
    else if (mouseWheel) zoomBy += Math.sign(dy) * 0.18;       // one wheel notch ≈ 20 %
    else { panX += dx; panY += dy; }                            // two-finger scroll
    if (!frame) frame = requestAnimationFrame(flush);
  };
  wrapper.addEventListener("wheel", onWheel, { passive: false, capture: true });
  return () => { wrapper.removeEventListener("wheel", onWheel, { capture: true }); if (frame) cancelAnimationFrame(frame); };
}

/** All of it in view, and nothing behind the search field and buttons over the top, or the key at the bottom. */
function whole(c: Core) {
  const top = window.innerWidth < 640 ? 124 : 64, under = window.innerWidth < 640 ? 0 : 50, side = window.innerWidth < 640 ? 20 : 50, b = c.elements().boundingBox();
  const zoom = Math.min(1.5, Math.max(c.minZoom(), Math.min((c.width() - 2 * side) / Math.max(1, b.w), (c.height() - top - under - 2 * side) / Math.max(1, b.h))));
  return { zoom, pan: { x: c.width() / 2 - zoom * (b.x1 + b.w / 2), y: top + (c.height() - top - under) / 2 - zoom * (b.y1 + b.h / 2) } };
}

export function MapPage() {
  const wrap = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const cy = useRef<Core | null>(null);
  const [data, setData] = useState<GraphData | null>(null);
  const [error, setError] = useState("");
  // ?space=<path>: only that space and its sub-spaces, with neighbours one link away in other spaces drawn faded.
  const [params] = useSearchParams();
  const only = params.get("space") ?? "";
  const [sel, setSel] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [view, setView] = useState<View>(() => stored("cf.map.view", window.innerWidth < 640 ? "list" : "groups") as View);
  const [groupBy, setGroupBy] = useState<GroupBy>(() => stored("cf.map.group", "type") as GroupBy);
  useEffect(() => { store("cf.map.view", view); store("cf.map.group", groupBy); }, [view, groupBy]);
  const load = () => { setData(null); setSel(null); setError(""); api.graph(only || undefined).then(setData, (e: Error) => setError(e.message)); };
  useEffect(load, [only]); // eslint-disable-line react-hooks/exhaustive-deps
  const groups = data ? groupNodes(data, groupBy) : [];

  useEffect(() => {
    if (!data || !box.current || !wrap.current || data.nodes.length <= 1 || view === "list") return;
    const color = (t: string) => css((TYPES[t] ?? ["", "--color-graphite"])[1]);
    const touch = window.matchMedia("(pointer: coarse)").matches;
    const minSize = touch ? 30 : 18;
    const grouped = view === "groups";
    const positions = grouped ? groupPositions(groups, box.current.clientWidth / Math.max(1, box.current.clientHeight)) : null;
    const c = cytoscape({
      container: box.current,
      elements: [
        ...(grouped ? groups.map((g) => ({ data: { id: `group:${g.key}`, label: `${g.label} · ${g.nodes.length}` }, classes: "group" })) : []),
        ...data.nodes.map((n) => ({ classes: n.outside ? "outside" : "", data: { id: n.id, label: n.outside ? `${n.label} (${spaceName(n.space)})` : n.label, type: n.type, parent: grouped ? `group:${groupKey(n, groupBy)}` : undefined,
          size: n.me ? 48 : minSize + Math.min(28, 5 * Math.sqrt(n.memories.length)) }, position: positions?.get(n.id) })),
        ...data.edges.map((e) => ({ data: { id: e.id, source: e.source, target: e.target, label: e.type.replace(/_/g, " ") }, classes: `${e.implicit ? "implicit" : ""}${grouped ? " quiet" : ""}` })),
      ],
      style: [
        { selector: "node", style: { "background-color": (n: cytoscape.NodeSingular) => color(n.data("type")), width: "data(size)", height: "data(size)", label: "data(label)",
          "font-family": "Schibsted Grotesk Variable, system-ui, sans-serif", "font-size": 12, color: css("--color-ink"), "text-valign": "bottom", "text-margin-y": 5,
          "text-wrap": "ellipsis", "text-max-width": "130px", "min-zoomed-font-size": 7 } },
        { selector: "node[type = 'you']", style: { "font-size": 14, "font-weight": 600 } },
        { selector: "node.group", style: { shape: "round-rectangle", "background-color": css("--color-sheet"), "background-opacity": 1, "border-width": 1, "border-color": css("--color-rule"),
          label: "data(label)", "text-valign": "top", "text-halign": "center", "text-margin-y": -8, "font-size": 13, "font-weight": 600, color: css("--color-graphite"),
          padding: "28px", "min-zoomed-font-size": 5, events: "no" } },
        { selector: "edge", style: { width: 1.3, "line-color": css("--color-rule"), "curve-style": "bezier", "target-arrow-shape": "triangle", "target-arrow-color": css("--color-rule"), "arrow-scale": 0.8 } },
        { selector: "edge.quiet", style: { opacity: 0.35 } },
        { selector: "edge.implicit", style: { "line-style": "dashed", "target-arrow-shape": "none" } },
        { selector: "edge.show", style: { opacity: 1, label: "data(label)", "font-size": 10, color: css("--color-graphite"), "text-rotation": "autorotate", "line-color": css("--color-iris"), "target-arrow-color": css("--color-iris"),
          "text-background-color": css("--color-paper"), "text-background-opacity": 1, "text-background-padding": "2px", width: 2 } },
        { selector: "node:selected", style: { "border-width": 3, "border-color": css("--color-iris") } },
        { selector: "node.outside", style: { opacity: 0.45, "border-width": 1, "border-style": "dashed", "border-color": css("--color-graphite") } },
        { selector: ".faded", style: { opacity: 0.12 } },
        { selector: "node.group.faded", style: { opacity: 0.5 } },
      ],
      layout: grouped ? { name: "preset", fit: false } as cytoscape.LayoutOptions
        : { name: "cose", animate: false, nodeRepulsion: () => 500000, nodeOverlap: 40, idealEdgeLength: () => 130, componentSpacing: 140, gravity: 40, numIter: 2500, padding: 80 } as cytoscape.LayoutOptions,
      minZoom: 0.1, maxZoom: 4, userZoomingEnabled: true, boxSelectionEnabled: false,
    });
    c.viewport(whole(c));
    const select = (n: cytoscape.NodeSingular) => {
      c.elements().removeClass("faded show"); c.elements().not(n.closedNeighborhood()).addClass("faded"); n.connectedEdges().addClass("show");
      c.$(":selected").unselect(); n.select(); setSel(n.id());
      // On phones the details cover the bottom half: bring the node into the top part of the view.
      if (window.innerWidth < 1024) c.animate({ pan: { x: c.width() / 2 - n.position().x * c.zoom(), y: c.height() * 0.25 - n.position().y * c.zoom() }, duration: 250, easing: "ease-out" });
    };
    c.on("tap", "node", (e) => { if (!(e.target as cytoscape.NodeSingular).hasClass("group")) select(e.target as cytoscape.NodeSingular); });
    c.on("tap", (e) => { if (e.target === c) { c.elements().removeClass("faded show"); c.$(":selected").unselect(); setSel(null); } });
    c.on("mouseover", "node", () => { box.current!.style.cursor = "pointer"; });
    c.on("mouseout", "node", () => { box.current!.style.cursor = ""; });
    cy.current = c;
    const unwheel = smoothWheel(wrap.current, c);
    const onResize = () => c.resize();
    window.addEventListener("resize", onResize);
    return () => { unwheel(); window.removeEventListener("resize", onResize); c.destroy(); cy.current = null; };
  }, [data, view, groupBy]); // eslint-disable-line react-hooks/exhaustive-deps

  // Keyboard: + and - zoom, 0 fits, Esc clears the selection.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const c = cy.current;
      if (!c || (e.target as HTMLElement).closest("input, textarea, select")) return;
      if (e.key === "+" || e.key === "=") zoom(1.25);
      else if (e.key === "-") zoom(0.8);
      else if (e.key === "0") c.animate({ ...whole(c), duration: 200, easing: "ease-out" });
      else if (e.key === "Escape") { c.elements().removeClass("faded show"); c.$(":selected").unselect(); setSel(null); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const zoom = (f: number) => {
    const c = cy.current; if (!c) return;
    c.animate({ zoom: { level: Math.min(c.maxZoom(), Math.max(c.minZoom(), c.zoom() * f)), renderedPosition: { x: c.width() / 2, y: c.height() / 2 } }, duration: 150 });
  };
  // Search waits until typing pauses, then highlights and moves once (no flicker while typing).
  useEffect(() => {
    const t = setTimeout(() => {
      const c = cy.current; if (!c) return;
      c.elements().removeClass("faded show");
      const q = fold(query.trim());
      if (!q) { if (!sel) return; c.$(":selected").unselect(); setSel(null); return; }
      const hits = c.nodes().filter((n) => !n.hasClass("group") && fold(String(n.data("label"))).includes(q));
      if (!hits.length) return;                                     // nothing yet: leave the view alone while they keep typing
      c.elements().not(hits.closedNeighborhood()).not(hits.parents()).addClass("faded");
      hits.connectedEdges().addClass("show");
      if (hits.length === 1) hits[0].emit("tap");
      else c.animate({ fit: { eles: hits, padding: 120 }, duration: 300, easing: "ease-out" });
    }, 350);
    return () => clearTimeout(t);
  }, [query, view]); // eslint-disable-line react-hooks/exhaustive-deps

  const node = data?.nodes.find((n) => n.id === sel);
  const links = sel && data ? data.edges.filter((e) => e.source === sel || e.target === sel) : [];
  const types = data ? [...new Set(data.nodes.map((n) => n.type))] : [];
  const btn = "inline-flex h-11 w-11 items-center justify-center text-graphite hover:bg-paper hover:text-ink sm:h-9 sm:w-9";

  return (
    <div ref={wrap} className="relative h-[calc(100dvh_-_4rem_-_env(safe-area-inset-bottom))] w-full overflow-hidden bg-paper lg:h-dvh">
      <div ref={box} hidden={view === "list"} role="img" aria-label="Map of your context. The Context page lists the same things." className="h-full w-full" />
      <h1 className="sr-only">Map</h1>

      <div className="pointer-events-none absolute inset-x-3 top-[max(0.75rem,env(safe-area-inset-top))] z-10 flex flex-col gap-2 sm:inset-x-5 sm:top-5 sm:flex-row sm:items-start sm:justify-between sm:gap-3">
        <div className="pointer-events-auto flex w-full gap-2 sm:max-w-[400px]">
        <Link to="/context" className="inline-flex min-h-11 shrink-0 items-center gap-1 rounded-md border border-rule bg-sheet pl-2 pr-3 text-sm shadow-sm hover:border-graphite"><ChevronLeft size={16} aria-hidden />Context</Link>
        <label className="relative min-w-0 flex-1">
          <span className="sr-only">Find on the map</span>
          <Search size={16} aria-hidden className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-graphite" />
          <input value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => { if (e.key === "Escape") setQuery(""); }} placeholder="Find a person or project"
            className="min-h-11 w-full rounded-md border border-rule bg-sheet py-2 pl-9 pr-3 shadow-sm" />
        </label></div>
        <div className="pointer-events-auto flex items-start gap-2 sm:flex-col sm:items-end">
        <div className="flex overflow-hidden rounded-md border border-rule bg-sheet text-sm shadow-sm" role="group" aria-label="View">
          {(["groups", "connections", "list"] as View[]).map((v) => (
            <button key={v} onClick={() => setView(v)} aria-pressed={view === v}
              className={`min-h-11 min-w-11 px-2.5 sm:px-3 lg:min-h-9 ${view === v ? "bg-ink text-paper" : "text-graphite hover:text-ink"}`}>{v === "groups" ? "Groups" : v === "connections" ? "Links" : "List"}</button>))}
        </div>
        {view !== "connections" && new Set(data?.nodes.map((n) => n.space)).size > 1 ? <label className="flex items-center gap-2 rounded-md border border-rule bg-sheet text-sm text-graphite shadow-sm sm:pl-3"><span className="hidden sm:inline">Group by</span>
          <select aria-label="Group by" value={groupBy} onChange={(e) => setGroupBy(e.target.value as GroupBy)} className="min-h-11 border-0 bg-transparent py-1 pl-3 text-ink sm:pl-0 lg:min-h-9">
            <option value="type">Type</option><option value="space">Space</option></select></label> : null}
        {view !== "list" ? <div className="fixed bottom-[calc(5rem+env(safe-area-inset-bottom))] right-3 flex flex-col overflow-hidden rounded-md border border-rule bg-sheet shadow-sm sm:static" role="group" aria-label="Zoom">
          <IconTip label="Zoom in (+)"><button className={btn} onClick={() => zoom(1.25)} aria-label="Zoom in"><Plus size={17} /></button></IconTip>
          <IconTip label="Zoom out (−)"><button className={`${btn} border-y border-rule`} onClick={() => zoom(0.8)} aria-label="Zoom out"><Minus size={17} /></button></IconTip>
          <IconTip label="Show everything (0)"><button className={btn} onClick={() => cy.current?.animate({ fit: { eles: cy.current.elements(), padding: 80 }, duration: 200 })} aria-label="Show everything"><Maximize2 size={15} /></button></IconTip>
        </div> : null}
        </div>
      </div>

      {only ? <div className="pointer-events-auto absolute bottom-[calc(5rem+env(safe-area-inset-bottom))] left-3 z-10 flex max-w-[calc(100%-5rem)] flex-wrap items-center gap-x-3 rounded-md border border-rule bg-sheet px-3 py-1 text-sm shadow-sm sm:bottom-auto sm:left-5 sm:top-[4.75rem]">
        <span>Only <Link to={`/spaces/${only}`} className="font-medium text-iris hover:underline">{spaceName(only)}</Link></span>
        <Link to="/map" className="inline-flex min-h-11 items-center text-graphite underline-offset-2 hover:text-ink hover:underline lg:min-h-9">Show everything</Link></div> : null}

      {view === "list" && data ? (
        <div className="absolute inset-0 overflow-y-auto px-3 pb-24 pt-[7.5rem] sm:px-5 sm:pt-28">
          <div className="mx-auto max-w-[880px] space-y-8">{groups.map((g) => {
            const q = fold(query.trim());
            const shown = q ? g.nodes.filter((n) => fold(n.label).includes(q)) : g.nodes;
            return shown.length ? (
              <section key={g.key} aria-label={g.label}>
                <h2 className="text-[13px] font-semibold uppercase tracking-wide text-graphite">{g.label} · {shown.length}</h2>
                <ul className="mt-2 divide-y divide-rule rounded-md border border-rule bg-sheet">{shown.map((n) => (
                  <li key={n.id}><button onClick={() => setSel(n.id)} className={`flex min-h-12 w-full items-center justify-between gap-3 px-4 py-3 text-left hover:bg-paper/60 ${sel === n.id ? "bg-iris-soft" : ""}`}>
                    <span className="flex items-center gap-3"><span aria-hidden className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: `var(${(TYPES[n.type] ?? ["", "--color-graphite"])[1]})` }} />
                      <span className={`font-medium ${n.outside ? "text-graphite" : ""}`}>{n.label}{n.outside ? <span className="font-normal"> ({spaceName(n.space)})</span> : null}</span></span>
                    <span className="shrink-0 text-[13px] text-graphite">{n.memories.length} {n.memories.length === 1 ? "memory" : "memories"}</span>
                  </button></li>))}</ul>
              </section>) : null;
          })}</div>
        </div>) : null}

      {error ? <div className="absolute inset-x-5 top-32 z-10"><LoadError message={error} retry={load} /></div> : null}
      {data && data.nodes.length <= 1 ? (
        <div className="absolute inset-0 flex items-center justify-center p-6"><div className="max-w-sm rounded-md border border-rule bg-sheet p-6 text-center">
          <p className="font-medium">Nothing to map yet.</p>
          <p className="mt-1 text-sm text-graphite">People, projects and organisations appear here once your AI tools save them, so you can see how they connect.</p>
          <Link to="/settings/import" className="mt-4 inline-flex min-h-11 items-center rounded-md bg-iris px-4 text-sm font-medium text-white dark:text-paper sm:min-h-9">Bring what your AI tools know</Link></div></div>) : null}

      {types.length && view !== "list" ? <ul className="pointer-events-none absolute bottom-3 left-3 hidden flex-wrap gap-x-4 gap-y-1 rounded-md bg-sheet/90 px-3 py-2 text-[12px] text-graphite shadow-sm sm:bottom-5 sm:left-5 sm:flex sm:max-w-[55%]">
        {types.map((t) => <li key={t} className="flex items-center gap-2"><span className="h-2.5 w-2.5 rounded-full" style={{ background: `var(${(TYPES[t] ?? ["", "--color-graphite"])[1]})` }} />{(TYPES[t] ?? [t])[0]}</li>)}
        <li className="flex items-center gap-2"><span className="w-4 border-t border-dashed border-graphite" />mentioned in your memories</li></ul> : null}

      {node ? (
        <aside aria-live="polite" className="absolute inset-x-0 bottom-0 max-h-[55%] overflow-y-auto rounded-t-xl border-t border-rule bg-sheet p-5 shadow-lg
                    sm:inset-x-auto sm:bottom-5 sm:right-5 sm:top-24 sm:max-h-none sm:w-[340px] sm:rounded-lg sm:border">
          <div className="flex items-start justify-between gap-2">
            <div><h2 className="text-lg font-semibold">{node.label}</h2>
              <p className="text-[13px] text-graphite">{node.me ? "This is you" : `${(TYPES[node.type] ?? [node.type])[0].replace(/s$/, "")}, ${spaceName(node.space)}`}</p></div>
            <IconTip label="Close (Esc)"><button onClick={() => { cy.current?.elements().removeClass("faded show"); cy.current?.$(":selected").unselect(); setSel(null); }} aria-label="Close" className={`${btn} rounded-md`}><X size={17} /></button></IconTip>
          </div>
          {node.memories.length ? <ul className="mt-3 divide-y divide-rule border-t border-rule">{node.memories.slice(0, 40).map((m) => (
            <li key={m.id} className="py-3"><KindMark kind={m.kind} label={kindName(m.kind) + (m.proposed ? ", waiting for review" : "")} /><p className="font-serif text-[16px] leading-snug">{m.text}</p></li>))}</ul>
            : <p className="mt-3 text-sm text-graphite">Nothing saved about this yet.</p>}
          {links.length ? <><h3 className="mt-4 text-[13px] font-semibold text-graphite">Connected to</h3>
            <ul className="mt-1 text-sm">{links.map((e) => { const other = data!.nodes.find((n) => n.id === (e.source === sel ? e.target : e.source)); return other ?
              <li key={e.id} className="py-1"><span className="text-graphite">{e.type.replace(/_/g, " ")} </span>
                <button className="inline-flex min-h-11 items-center text-iris hover:underline lg:min-h-0" onClick={() => { if (cy.current) cy.current.getElementById(other.id).emit("tap"); else setSel(other.id); }}>{other.label}</button></li> : null; })}</ul></> : null}
          {!node.me ? <Link to={`/context?about=${encodeURIComponent(node.id)}`} className="mt-4 inline-block text-sm text-iris hover:underline">Edit in Context</Link> : null}
        </aside>) : null}
    </div>
  );
}
