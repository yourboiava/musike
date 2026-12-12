import { Capacitor } from "@capacitor/core";
import { ArrowClockwiseIcon, ArrowSquareOutIcon, CaretRightIcon, DownloadSimpleIcon } from "@phosphor-icons/react";
import { useEffect, useState } from "react";
import { Modal } from "./Modal";
import { isNewer, RELEASES_PAGE } from "../../../server/src/appReleases";
import { getLang, useT } from "../i18n";
import { api, type AppFile, type AppFiles, type AppPlatform } from "../lib/api";
import { UPDATE_REPO } from "../lib/brand";
import { desktop } from "../lib/desktop";

const NAMES: Record<AppPlatform, string> = {
  android: "Android",
  windows: "Windows",
  windowsLite: "Windows",
  linux: "Linux",
  macArm64: "macOS (Apple silicon)",
  macX64: "macOS (Intel)",
  ios: "iPhone",
};
const PHONES: AppPlatform[] = ["android", "ios"];
const COMPUTERS: AppPlatform[] = ["windows", "windowsLite", "linux", "macArm64", "macX64"];

/** The app this is, if it's one: its update comes first. */
function thisApp(): AppPlatform | null {
  if (desktop) {
    if (desktop.platform === "win32") return desktop.lite ? "windowsLite" : "windows";
    if (desktop.platform === "darwin") return desktop.arch === "x64" ? "macX64" : "macArm64";
    return desktop.platform === "linux" ? "linux" : null;
  }
  const p = Capacitor.getPlatform();
  return p === "android" || p === "ios" ? p : null;
}

const inApp = () => !!desktop || Capacitor.isNativePlatform();

/**
 * Opens a download: in the apps, the system's browser downloads it (Android then offers to install it). In a
 * browser, a download link: opening the file in this tab would be a navigation, which stops what plays.
 */
function open(href: string, download: boolean) {
  Object.assign(document.createElement("a"), { href, ...(inApp() || !download ? { target: "_blank", rel: "noopener" } : { download: "" }) }).click();
}

/** The file of a platform opened for download: GitHub's link, or a signed one from the server. */
async function downloadFile(f: AppFile, p: AppPlatform) {
  open(f.url ?? (await api.appUpdateUrl(p)), true);
}

const CHECK_MS = 3 * 3600_000;
const POLL_MS = 3000;
const LATER_KEY = "musikava:updateLater";

/**
 * In the apps: at start and every few hours, a newer build of this app (the server's, or GitHub's on its own) is
 * offered once per version. "Later" keeps quiet until the next version; Settings > Update the app still has it.
 */
export function AppUpdatePrompt() {
  const t = useT();
  const [offer, setOffer] = useState<{ p: AppPlatform; f: AppFile; version: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const p = thisApp();
    if (!p) return;
    const check = () =>
      api.appUpdates().then(
        (files) => {
          const f = files?.[p];
          const version = f?.version;
          if (!f || !version || !isNewer(version, __APP_VERSION__) || localStorage.getItem(LATER_KEY) === version) return;
          setOffer({ p, f, version });
        },
        () => {},
      );
    const first = setTimeout(check, 8000);
    const every = setInterval(check, CHECK_MS);
    return () => {
      clearTimeout(first);
      clearInterval(every);
    };
  }, []);
  if (!offer) return null;
  const later = () => {
    localStorage.setItem(LATER_KEY, offer.version);
    setOffer(null);
  };
  return (
    <Modal open onClose={later} title={t.appUpdate.prompt(offer.version)}>
      <div className="flex flex-col gap-4">
        <p className="text-sm text-fg-2">{t.appUpdate.promptBody(__APP_VERSION__)}</p>
        {offer.p === "ios" && <p className="text-xs text-fg-3">{t.appUpdate.ios}</p>}
        {error && <p className="text-xs text-danger">{error}</p>}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={later} className="h-11 rounded-full px-5 text-sm font-medium text-fg-2 hover:text-fg">
            {t.appUpdate.later}
          </button>
          <button
            type="button"
            onClick={() =>
              downloadFile(offer.f, offer.p).then(
                () => setOffer(null),
                (e: unknown) => setError(e instanceof Error ? e.message : String(e)),
              )
            }
            className="flex h-11 items-center gap-2 rounded-full bg-accent px-5 text-sm font-semibold text-accent-ink"
          >
            <DownloadSimpleIcon size={18} weight="bold" />
            {t.appUpdate.update}
          </button>
        </div>
      </div>
    </Modal>
  );
}

/**
 * Settings > Update the app: the builds the server keeps (server/src/appUpdates.ts), or, with no server (an app on
 * its own), the latest release's files on GitHub. This app first, with its version against the latest; the others
 * folded below, phones and computers apart. A server's file opens with a signed link (the browser has no session).
 */
export function AppUpdateSection() {
  const t = useT();
  const [files, setFiles] = useState<AppFiles | null>(null);
  const [busy, setBusy] = useState<AppPlatform | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  useEffect(() => {
    const ctl = new AbortController();
    api.appUpdates(ctl.signal).then(setFiles, () => setFiles(null));
    return () => ctl.abort();
  }, []);
  // While the server checks and downloads: asked back every few seconds, then the list it now keeps.
  useEffect(() => {
    if (!checking || !api.checkAppUpdates) return;
    const every = setInterval(() => {
      api.checkAppUpdates!(false).then(
        (r) => {
          if (r.checking) return;
          setChecking(false);
          api.appUpdates().then(setFiles, () => {});
        },
        (e: unknown) => {
          setChecking(false);
          setError(e instanceof Error ? e.message : String(e));
        },
      );
    }, POLL_MS);
    return () => clearInterval(every);
  }, [checking]);
  if (!files) return null;

  const mine = thisApp();
  const github = Object.values(files).some((f) => f?.url);
  const checkNow = () => {
    setError(null);
    api.checkAppUpdates!(true).then(
      () => setChecking(true),
      (e: unknown) => setError(e instanceof Error ? e.message : String(e)),
    );
  };
  const download = async (p: AppPlatform) => {
    const f = files[p];
    if (!f) return;
    setBusy(p);
    setError(null);
    try {
      await downloadFile(f, p);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const fileLine = (f: AppFile | null) =>
    f ? t.appUpdate.file(f.version ?? f.tag, new Date(f.date).toLocaleDateString(getLang()), `${(f.size / 1_048_576).toFixed(1)} MB`) : t.appUpdate.none;

  const row = (p: AppPlatform, main: boolean) => {
    const f = files[p];
    return (
      <div key={p} className="flex items-center justify-between gap-3 px-3 py-2.5">
        <span className="min-w-0">
          <span className="block text-sm font-medium">{p === "windowsLite" ? t.appUpdate.lite : NAMES[p]}</span>
          <span className="block truncate text-xs text-fg-2">{fileLine(f)}</span>
          {p === "ios" && f && <span className="block text-xs text-fg-3">{t.appUpdate.ios}</span>}
        </span>
        <button
          type="button"
          disabled={!f || busy !== null}
          onClick={() => void download(p)}
          className={
            main
              ? "flex h-9 shrink-0 items-center gap-1.5 rounded-full bg-accent px-3.5 text-sm font-semibold text-accent-ink disabled:opacity-40"
              : "flex h-9 shrink-0 items-center gap-1.5 rounded-full bg-surface-3 px-3.5 text-sm font-medium ring-1 ring-line hover:bg-surface-4 disabled:opacity-40"
          }
        >
          <DownloadSimpleIcon size={16} weight="bold" />
          {t.appUpdate.download}
        </button>
      </div>
    );
  };

  // The light Windows app only while its builds exist (the test before 1.1), and never twice.
  const others = (list: AppPlatform[]) => list.filter((p) => p !== mine && (p !== "windowsLite" || files.windowsLite));
  const group = (title: string, list: AppPlatform[]) =>
    list.length > 0 && (
      <div className="flex flex-col gap-1">
        <span className="px-1 text-xs text-fg-3">{title}</span>
        <div className="flex flex-col divide-y divide-line rounded-[16px] bg-surface-1 ring-1 ring-line">{list.map((p) => row(p, false))}</div>
      </div>
    );

  const latest = mine ? files[mine]?.version : null;
  const status = latest ? (isNewer(latest, __APP_VERSION__) ? t.appUpdate.newer : t.appUpdate.upToDate) : null;

  return (
    <section className="flex flex-col gap-2">
      <h3 className="text-xs font-medium text-fg-3">{t.appUpdate.title}</h3>
      <p className="text-xs text-fg-2">
        {github ? t.appUpdate.bodyGithub : t.appUpdate.body}
      </p>
      {!github && api.checkAppUpdates && (
        <button
          type="button"
          disabled={checking}
          onClick={checkNow}
          className="flex h-9 items-center gap-1.5 self-start rounded-full bg-surface-3 px-3.5 text-sm font-medium ring-1 ring-line hover:bg-surface-4 disabled:opacity-60"
        >
          <ArrowClockwiseIcon size={16} weight="bold" className={checking ? "animate-spin" : undefined} />
          {checking ? t.appUpdate.checking : t.appUpdate.checkNow}
        </button>
      )}
      {mine && (
        <div className="flex flex-col rounded-[16px] bg-surface-1 ring-1 ring-line">
          <div className="flex flex-wrap items-baseline justify-between gap-x-3 px-3 pt-2.5 text-xs text-fg-2">
            <span className="font-medium text-fg-3">{t.appUpdate.thisApp}</span>
            <span>
              {t.appUpdate.installed} {__APP_VERSION__}
              {latest && ` · ${t.appUpdate.latest} ${latest}`}
              {status && <span className={latest && isNewer(latest, __APP_VERSION__) ? "ml-2 font-semibold text-accent-text" : "ml-2"}>{status}</span>}
            </span>
          </div>
          {row(mine, true)}
          <span className="px-3 pb-2 text-[11px] text-fg-3">{github ? t.appUpdate.fromGithub : t.appUpdate.fromServer}</span>
        </div>
      )}
      <details className="group flex flex-col gap-2" open={!mine}>
        <summary className="flex cursor-pointer list-none items-center gap-1.5 rounded-lg px-1 py-1 text-sm font-medium text-fg-2 hover:text-fg focus-visible:outline-2 focus-visible:outline-accent">
          <CaretRightIcon size={14} weight="bold" className="transition-transform group-open:rotate-90" />
          {t.appUpdate.others}
        </summary>
        <div className="mt-2 flex flex-col gap-3">
          {group(t.appUpdate.phones, others(PHONES))}
          {group(t.appUpdate.computers, others(COMPUTERS))}
          <button
            type="button"
            onClick={() => open(RELEASES_PAGE(UPDATE_REPO), false)}
            className="flex items-center gap-1.5 self-start px-1 text-xs text-fg-2 hover:text-fg"
          >
            <ArrowSquareOutIcon size={14} />
            {t.appUpdate.allFiles}
          </button>
        </div>
      </details>
      {error && <p className="text-xs text-danger">{error}</p>}
    </section>
  );
}
