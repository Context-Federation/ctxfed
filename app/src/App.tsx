import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { BrowserRouter, Link, Navigate, Route, Routes, useParams } from "react-router-dom";
import { api, type ApiError, type Me } from "./api";
import { Layout } from "./components/Layout";
import { MessagesProvider } from "./components/Messages";
import { useGivesBack } from "./components/focus";
import { Button, LoadError, nameSpaces } from "./components/ui";
import { Context } from "./pages/Context";
import { Home } from "./pages/Home";
import { Review } from "./pages/Review";
import { Timeline } from "./pages/Timeline";
import { Billing } from "./pages/Billing";
import { Team } from "./pages/Team";
import { Chats } from "./pages/Chats";
import { Connections } from "./pages/Connections";
import { BringIn, DeleteAccount, Settings } from "./pages/Settings";
import { Spaces } from "./pages/Spaces";
import { SpaceOverviewPage } from "./pages/SpaceOverview";
import { Share } from "./pages/Share";
import { Admin } from "./pages/Admin";
import { SkillPage, SkillReviewPage, Skills } from "./pages/Skills";
import { Knowledge } from "./pages/Knowledge";
import { SourcesPage } from "./pages/KnowledgeSources";

// The map pulls in the graph library: load it only when opened.
const MapPage = lazy(() => import("./pages/Map").then((m) => ({ default: m.MapPage }), () => ({ default: MapMissing })));
const MapMissing = () => <div className="mx-auto max-w-[880px] px-4 py-10"><h1 className="mb-4 text-[28px] font-semibold tracking-tight">Map</h1>
  <LoadError message="We couldn't load the map. Check your connection and try again." retry={() => location.reload()} /></div>;

export function App() {
  const [me, setMe] = useState<Me | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const refresh = useCallback(() => { api.me().then((m) => { nameSpaces(m.spaces); setMe(m); setError(null); }, (e: ApiError) => setError(e)); }, []);
  useEffect(refresh, [refresh]);
  // Only when there is nothing to show yet: losing the connection later never takes the page away.
  if (error && !me) return <NoStart error={error} retry={refresh} />;
  if (!me) return <div aria-busy className="p-8 text-graphite">Loading…</div>;
  return (
    <BrowserRouter basename="/app">
      <MessagesProvider><Layout me={me}>
        <Routes>
          <Route path="/" element={<Home me={me} onChange={refresh} />} />
          <Route path="/context" element={<Context me={me} onChange={refresh} />} />
          <Route path="/map" element={<Suspense fallback={<p className="p-8 text-graphite">Loading the map…</p>}><MapPage /></Suspense>} />
          <Route path="/timeline" element={<Timeline me={me} onChange={refresh} />} />
          {me.features.includes("plan") ? <Route path="/billing" element={<Billing />} /> : null}
          {me.features.includes("team") ? <Route path="/team" element={<Team />} /> : null}
          {me.features.includes("library") ? <><Route path="/chats" element={<Chats me={me} />} /><Route path="/sessions/:id" element={<Chats me={me} />} /></> : null}
          {/* One route, so opening and closing a document keeps the page (and its search) mounted. */}
          {me.features.includes("knowledge") ? <><Route path="/knowledge/sources" element={<SourcesPage me={me} />} /><Route path="/knowledge/:id?" element={<Knowledge me={me} onChange={refresh} />} /></> : null}
          <Route path="/review" element={<Review onChange={refresh} />} />
          <Route path="/skills" element={<Skills />} />
          <Route path="/skills/:id" element={<SkillPage />} />
          <Route path="/skills/:id/versions/:version" element={<SkillReviewPage onChange={refresh} />} />
          <Route path="/connections" element={<Connections me={me} onChange={refresh} />} />
          <Route path="/spaces" element={<Spaces me={me} onChange={refresh} />} />
          <Route path="/share" element={<Share me={me} onChange={refresh} />} />
          <Route path="/setup/company" element={<Navigate to="/share" replace />} />
          {/* A space path can have slashes (novapay/engineering): the rest of the URL is the path. */}
          <Route path="/spaces/*" element={<Space me={me} onChange={refresh} />} />
          <Route path="/settings" element={<Settings me={me} />} />
          <Route path="/settings/import" element={<BringIn onChange={refresh} />} />
          <Route path="/settings/delete" element={<DeleteAccount me={me} />} />
          {me.admin ? <Route path="/admin" element={<Admin />} /> : null}
          <Route path="*" element={<NotFound />} />
        </Routes>
      </Layout></MessagesProvider>
    </BrowserRouter>
  );
}

/** Your own space is your context: it has no members, and no page of its own. */
function Space({ me, onChange }: { me: Me; onChange: () => void }) {
  const path = useParams()["*"] ?? "";
  return path.startsWith("~") ? <Navigate replace to={me.spaces.length > 1 ? `/context?space=${encodeURIComponent(path)}` : "/context"} /> : <SpaceOverviewPage me={me} onChange={onChange} />;
}

function NoStart({ error, retry }: { error: ApiError; retry: () => void }) {
  const box = useGivesBack<HTMLElement>();
  return (
    <main ref={box} role="alert" className="mx-auto max-w-[60ch] px-4 pt-[12vh]">
      <h1 className="text-[28px] font-semibold tracking-tight">{error.status ? "Something went wrong" : "No connection"}</h1>
      <p className="mt-2 text-graphite">{error.message}</p>
      <Button variant="primary" className="mt-6" onClick={retry}>Try again</Button>
    </main>);
}

function NotFound() {
  return (
    <div className="max-w-[60ch]">
      <p className="text-[13px] text-graphite">Error 404</p>
      <h1 className="mt-1 text-[28px] font-semibold tracking-tight">Page not found</h1>
      <p className="mt-2 text-graphite">There's nothing at this address. It may have moved when the app was rebuilt.</p>
      <Link to="/" className="mt-6 inline-flex min-h-11 items-center rounded-md bg-iris px-4 text-sm font-medium text-white dark:text-paper sm:min-h-9">Go to Home</Link>
    </div>
  );
}
