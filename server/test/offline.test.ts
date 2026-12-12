// The phone's link to its server (web/src/native/offline.ts): with the server out of reach the app goes on from the
// phone, keeps the changes, and sends them when the server is back.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, test } from "node:test";

// Just enough of a browser for the module and the stores it imports.
const store = new Map<string, string>();
/** The page's storage limit, in characters (a browser's is about five million): set low by the test that fills it. */
let quota = Infinity;
const used = () => [...store].reduce((n, [k, v]) => n + k.length + v.length, 0);
Object.assign(globalThis, {
  localStorage: {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      if (used() - (store.get(k)?.length ?? 0) + String(v).length > quota) throw new Error("QuotaExceededError");
      store.set(k, String(v));
    },
    removeItem: (k: string) => void store.delete(k),
    get length() {
      return store.size;
    },
    key: (i: number) => [...store.keys()][i] ?? null,
  },
  window: globalThis,
  addEventListener: () => {},
  matchMedia: () => ({ matches: false, addEventListener() {} }),
  document: {
    addEventListener: () => {},
    querySelector: () => null,
    documentElement: { lang: "", dataset: {}, style: { setProperty() {} }, classList: { toggle() {}, add() {}, remove() {} } },
    visibilityState: "visible",
    hidden: false,
  },
  location: { href: "https://localhost/", origin: "https://localhost", reload() {} },
});

const { offlineCapable } = await import("../../web/src/native/offline.js");
const { ApiError } = await import("../../web/src/lib/apiTypes.js");

// The link keeps retry and refresh timers of its own (the app runs as long as it's open): the file ends here.
after(() => setImmediate(() => process.exit(0)));

const track = { id: "AAAAAAAAAAA", title: "Song", artist: "Artist", album: "", duration: 200, thumb: "", art: "", kind: "song" as const };

/** A Musikava server for the health check: up or not, as the test says. */
async function healthServer() {
  let up = false;
  const http = createServer((_req, res) => {
    res.writeHead(up ? 200 : 503, { "content-type": "application/json" }).end(JSON.stringify({ ok: up }));
  });
  await new Promise<void>((done) => http.listen(0, "127.0.0.1", done));
  return { url: `http://127.0.0.1:${(http.address() as AddressInfo).port}`, setUp: (v: boolean) => (up = v), close: () => http.close() };
}

test("server out of reach: catalog from the phone, sign-in state as last time, changes queued and sent when it's back", async () => {
  const health = await healthServer();
  let reachable = false;
  const sent: string[] = [];
  // The server: every call fails as a network error until it is reachable again.
  const server = new Proxy({} as Record<string, unknown>, {
    get: (_, key: string) => async (...args: unknown[]) => {
      if (!reachable) throw new ApiError(0, "network");
      sent.push(key);
      if (key === "authStatus") return { enabled: true, setup: false, user: { id: 1, username: "ava", role: "admin", owner: true, mustChangePassword: false } };
      if (key === "addFavorite") return { favorites: [args[0]] };
      return null;
    },
  });
  const phone = () =>
    new Proxy({} as Record<string, unknown>, {
      get: (_, key: string) => async () => (key === "search" ? [{ ...track, id: "PHONEPHONE1" }] : null),
    });
  store.set("musikava:offline-auth", JSON.stringify({ enabled: true, setup: false, user: { id: 1, username: "ava", role: "admin", owner: true, mustChangePassword: false } }));
  const link = offlineCapable({ url: health.url, server: server as never, phone: phone as never });

  try {
    // The sign-in state the server gave last time, at once: no blank screen while the server is tried.
    const started = Date.now();
    const auth = await link.api.authStatus();
    assert.equal(auth.user?.username, "ava");
    assert.ok(Date.now() - started < 500, "not waited for the server");

    // Search: from the phone, not an error.
    const found = await link.api.search("song", "song");
    assert.equal(found[0]?.id, "PHONEPHONE1");
    assert.equal(link.online(), false);

    // A favourite: queued, then sent once the server answers again.
    await link.api.addFavorite(track);
    assert.equal(link.link.pending, 1);
    reachable = true;
    health.setUp(true);
    assert.equal(await link.link.retry(true), true);
    assert.ok(sent.includes("addFavorite"), "the queued change reached the server");
    assert.equal(link.link.pending, 0);
  } finally {
    health.close();
  }
});

test("storage full: a change made offline is kept, the saved log goes instead", async () => {
  store.clear();
  store.set("musikava:logs", "x".repeat(9_900));
  quota = 10_000;
  const down = new Proxy({} as Record<string, unknown>, { get: () => async () => Promise.reject(new ApiError(0, "network")) });
  const phone = () => new Proxy({} as Record<string, unknown>, { get: () => async () => null });
  const link = offlineCapable({ url: "http://127.0.0.1:9", server: down as never, phone: phone as never });
  await link.api.search("song", "song");
  await link.api.addFavorite(track);
  assert.equal(link.link.pending, 1, "the change is in the queue");
  assert.equal(store.has("musikava:logs"), false);
  quota = Infinity;
});
