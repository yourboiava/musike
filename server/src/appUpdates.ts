import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { createHash } from "node:crypto";
import { writeAtomic } from "./atomicWrite.js";
import { assetsOf, emptyFiles, fetchRelease, githubFiles, PLATFORMS, versionOf, type AppFile, type AppFiles, type Platform } from "./appReleases.js";

/**
 * The apps' latest builds, kept by the server for its devices (Settings > Update the app): the Android APK, the
 * Windows installer, the Linux AppImage, the macOS .dmg (Apple silicon and Intel) and the iPhone IPA of the repository's latest release on GitHub, fetched at start and every few
 * hours into data/updates (or, with the "community" channel, the community-build prerelease the CI refreshes on
 * every push to the community branch), one file per platform (the one before it removed once the new one is whole).
 */

export { assetsOf, isPlatform, PLATFORMS, type AppFile, type AppFiles, type Platform } from "./appReleases.js";

const CHECK_MS = 3 * 3600_000;
const MANIFEST = "manifest.json";

export function appUpdates(
  dataDir: string,
  repo: string,
  channel: "release" | "community",
  log: { warn: (o: object, m: string) => void },
  /** The builds kept (MUSIKAVA_UPDATE_PLATFORMS): the others aren't downloaded, and one kept before is removed. */
  platforms: readonly Platform[] = PLATFORMS,
) {
  const dir = path.join(dataDir, "updates");

  const read = (): AppFiles => {
    try {
      const v = JSON.parse(fs.readFileSync(path.join(dir, MANIFEST), "utf8")) as Record<string, unknown>;
      const out = emptyFiles();
      for (const p of platforms) {
        const f = v[p] as AppFile | null | undefined;
        // Kept before versions were recorded: worked out from the tag.
        if (f && typeof f.name === "string" && /^[\w.-]+$/.test(f.name) && fs.existsSync(path.join(dir, f.name))) out[p] = { ...f, version: f.version ?? versionOf(f.tag) };
      }
      return out;
    } catch {
      return emptyFiles();
    }
  };

  const write = async (files: AppFiles) => {
    await writeAtomic(path.join(dir, MANIFEST), JSON.stringify(files));
  };

  /**
   * Downloads into a .part file, renamed when whole and, when GitHub gives its SHA-256, the same: a stop halfway or a
   * file changed on the way never becomes an installer to hand out.
   */
  const fetchFile = async (url: string, name: string, size: number, sha256: string | null) => {
    const res = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(30 * 60_000) });
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
    const part = path.join(dir, `${name}.part`);
    await pipeline(Readable.fromWeb(res.body as WebReadableStream), fs.createWriteStream(part));
    if ((await fs.promises.stat(part)).size !== size) throw new Error("incomplete download");
    if (sha256) {
      const hash = createHash("sha256");
      await pipeline(fs.createReadStream(part), hash);
      if (hash.digest("hex") !== sha256) {
        await fs.promises.rm(part, { force: true });
        throw new Error("checksum mismatch");
      }
    }
    await fs.promises.rename(part, path.join(dir, name));
  };

  let running = false;
  const check = async () => {
    if (running) return;
    running = true;
    try {
      await fs.promises.mkdir(dir, { recursive: true });
      const offered = assetsOf(await fetchRelease(repo, channel));
      let files = read();
      // A build no longer wanted: its file goes (read() already leaves it out of the list).
      const kept = new Set(Object.values(files).flatMap((f) => (f ? [f.name] : [])));
      for (const name of await fs.promises.readdir(dir)) {
        if (name !== MANIFEST && !name.endsWith(".part") && !kept.has(name)) await fs.promises.rm(path.join(dir, name), { force: true });
      }
      for (const p of platforms) {
        const next = offered[p];
        const have = files[p];
        if (!next || (have && have.name === next.name && have.size === next.size && have.tag === next.tag && have.date === next.date)) continue;
        try {
          await fetchFile(next.url, `${p}-${next.name}`, next.size, next.sha256);
          const { url: _u, sha256: _s, ...file } = next;
          files = { ...files, [p]: { ...file, name: `${p}-${next.name}` } };
          await write(files);
          if (have && have.name !== files[p]!.name) await fs.promises.rm(path.join(dir, have.name), { force: true });
        } catch (e) {
          log.warn({ err: e, platform: p }, "app update download failed");
        }
      }
    } catch (e) {
      log.warn({ err: e }, "app update check failed");
    } finally {
      running = false;
    }
  };

  // Without keeping files (the desktop app's own server): the release's links, asked at most once an hour.
  let listed: { at: number; files: Promise<AppFiles> } | null = null;
  const links = (): Promise<AppFiles> => {
    if (!listed || Date.now() - listed.at > 3600_000) {
      const files = githubFiles(repo, channel).catch((e: unknown) => {
        listed = null;
        throw e;
      });
      listed = { at: Date.now(), files };
    }
    return listed.files;
  };

  return {
    files: read,
    links,
    pathOf: (p: Platform): { file: string; name: string; size: number } | null => {
      const f = read()[p];
      return f ? { file: path.join(dir, f.name), name: f.name.slice(p.length + 1), size: f.size } : null;
    },
    /** Settings > Update the app, "Check now": a check started at once (none if one runs), without waiting for it. */
    checkNow(): void {
      void check();
    },
    /** A check (and its downloads) still going. */
    checking: () => running,
    /** Checks now and every few hours; returns the stop. */
    keep(): () => void {
      const first = setTimeout(() => void check(), 20_000);
      const every = setInterval(() => void check(), CHECK_MS);
      first.unref();
      every.unref();
      return () => {
        clearTimeout(first);
        clearInterval(every);
      };
    },
  };
}
