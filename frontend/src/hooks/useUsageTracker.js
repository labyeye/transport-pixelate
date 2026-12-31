// Sends page views and crashes to the backend (/api/telemetry) so the Pixelate Nest agency dashboard can show live
// usage: same events as the other Nest products. Call once inside <BrowserRouter> and <AuthProvider>. Never throws.
// Clicks are not recorded: a row in a passenger list can carry a child's name.
import { useEffect } from "react";
import { useLocation } from "react-router-dom";
import { useAuth } from "@/contexts/AuthContext";

const URL_ = (import.meta.env.VITE_API_URL ?? "/api/v1").replace(/\/v1\/?$/, "") + "/telemetry";
const queue = [];
let timer;
let identity = {};
let hooked = false;

function flush() {
  timer = undefined;
  if (!queue.length) return;
  // `ago` instead of a clock time, because device clocks are often wrong. Identity is filled in here too: the first
  // screen after a reload is recorded before the signed-in user has loaded.
  const events = queue.splice(0, 20).map(({ at, ...e }) => ({ platform: "web", ...identity, ...e, ago: Date.now() - at }));
  try {
    fetch(URL_, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ events }),
      keepalive: true,
    }).catch(() => {});
  } catch {
    /* ignore */
  }
  if (queue.length) timer = setTimeout(flush, 2000);
}
function push(e) {
  if (queue.length > 100) return;
  queue.push({ ...identity, ...e, at: Date.now() });
  timer ??= setTimeout(flush, 8000);
}
function flushAll() {
  clearTimeout(timer);
  while (queue.length) flush();
  clearTimeout(timer);
  timer = undefined;
}

export function useUsageTracker() {
  const { pathname } = useLocation();
  const { user } = useAuth();
  const userId = user?.id ?? user?._id;
  const role = user?.role;

  useEffect(() => {
    identity = userId ? { userId, role } : {};
  }, [userId, role]);

  useEffect(() => {
    if (hooked) return;
    hooked = true;
    window.addEventListener("error", (ev) =>
      push({ type: "crash", path: location.pathname, message: ev.message, stack: ev.error?.stack }),
    );
    window.addEventListener("unhandledrejection", (ev) =>
      push({ type: "error", path: location.pathname, message: String(ev.reason?.message ?? ev.reason), stack: ev.reason?.stack }),
    );
    // Leaving the tab stops the clock on this screen; coming back restarts it.
    document.addEventListener("visibilitychange", () => {
      push({ type: document.hidden ? "leave" : "resume", path: location.pathname });
      if (document.hidden) flushAll();
    });
    window.addEventListener("pagehide", flushAll);
  }, []);

  useEffect(() => {
    push({ type: "page", path: pathname });
  }, [pathname]);
}
