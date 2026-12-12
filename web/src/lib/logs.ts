import { api, saveFile } from "./api";

/**
 * This device's log: what the app writes to the console, uncaught errors and rejected promises, kept 24 hours
 * (localStorage, so a crash or a restart doesn't lose them). Settings > Advanced exports it, with the server's.
 */
export type LogLevel = "debug" | "info" | "warn" | "error";
export interface LogEntry {
  at: number;
  level: LogLevel;
  msg: string;
}

const KEY = "musikava:logs";
const KEEP_MS = 24 * 60 * 60_000;
/**
 * Ceilings that keep localStorage small (about a million characters at most, of the page's five): the oldest lines go
 * first, long ones are cut. The offline queue lives there too, and a full storage would lose its changes.
 */
const MAX_ENTRIES = 1000;
const MAX_CHARS = 1000;
const SAVE_DELAY_MS = 2000;

/** This session's lines. The saved ones (the last 24 hours, up to megabytes) join them at the first save, not at startup. */
let entries: LogEntry[] = [];
let savedRead = false;
let timer: ReturnType<typeof setTimeout> | null = null;

function load(): LogEntry[] {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? "[]") as unknown;
    return Array.isArray(raw) ? (raw as LogEntry[]).filter((e) => Date.now() - e.at < KEEP_MS) : [];
  } catch {
    return [];
  }
}

function save() {
  timer = null;
  if (!savedRead) {
    savedRead = true;
    entries = [...load(), ...entries];
  }
  entries = entries.filter((e) => Date.now() - e.at < KEEP_MS).slice(-MAX_ENTRIES);
  try {
    localStorage.setItem(KEY, JSON.stringify(entries));
  } catch {
    // Storage full: keep half and try once more, rather than lose the newest.
    entries = entries.slice(-Math.floor(MAX_ENTRIES / 2));
    try {
      localStorage.setItem(KEY, JSON.stringify(entries));
    } catch {
      /* the log stays in memory for this session */
    }
  }
}

function text(arg: unknown): string {
  if (arg instanceof Error) return `${arg.name}: ${arg.message}${arg.stack ? `\n${arg.stack}` : ""}`;
  if (typeof arg === "string") return arg;
  try {
    return JSON.stringify(arg);
  } catch {
    return String(arg);
  }
}

export function record(level: LogLevel, args: unknown[]): void {
  entries.push({ at: Date.now(), level, msg: args.map(text).join(" ").slice(0, MAX_CHARS) });
  timer ??= setTimeout(save, SAVE_DELAY_MS);
}

let installed = false;

/** Called once at startup: from then on the console, uncaught errors and rejections land in the log. */
export function installLogCollector(): void {
  if (installed) return;
  installed = true;
  for (const level of ["debug", "info", "warn", "error"] as const) {
    const original = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      record(level, args);
      original(...args);
    };
  }
  const originalLog = console.log.bind(console);
  console.log = (...args: unknown[]) => {
    record("info", args);
    originalLog(...args);
  };
  window.addEventListener("error", (e) => record("error", [e.error ?? e.message, `at ${e.filename}:${e.lineno}:${e.colno}`]));
  window.addEventListener("unhandledrejection", (e) => record("error", ["Unhandled rejection:", e.reason]));
  // Leaving or hiding the page: written now, not 2 s later when the page may be gone.
  window.addEventListener("pagehide", save);
  document.addEventListener("visibilitychange", () => document.visibilityState === "hidden" && save());
}

const SERVER_LEVELS: Record<number, LogLevel> = { 10: "debug", 20: "debug", 30: "info", 40: "warn", 50: "error", 60: "error" };

/** The server's pino lines as entries (unreadable ones kept as plain info lines). */
function serverEntries(lines: string[]): LogEntry[] {
  return lines.map((line) => {
    try {
      const j = JSON.parse(line) as { time?: number; level?: number; msg?: string };
      return { at: j.time ?? 0, level: SERVER_LEVELS[j.level ?? 30] ?? "info", msg: line };
    } catch {
      return { at: 0, level: "info", msg: line };
    }
  });
}

function format(title: string, list: LogEntry[]): string {
  const rows = list.map((e) => `${new Date(e.at).toISOString()} ${e.level.toUpperCase().padEnd(5)} ${e.msg}`);
  return `== ${title} (${list.length}) ==\n${rows.join("\n")}\n`;
}

/**
 * Saves the last 24 hours as a text file: this device's log and the server's (when there is one and this user may
 * read it). `errorsOnly`: warnings and errors only.
 */
export async function exportLogs(errorsOnly: boolean): Promise<void> {
  save();
  const keep = (e: LogEntry) => !errorsOnly || e.level === "warn" || e.level === "error";
  let server: string;
  try {
    server = format("Server", serverEntries(await api.serverLogs()).filter(keep));
  } catch (e) {
    server = `== Server ==\n(${(e as Error).message})\n`;
  }
  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");
  const body = [`Musikava ${errorsOnly ? "errors" : "logs"}, ${new Date().toISOString()}`, `${navigator.userAgent}\n`, format("This device", entries.filter(keep)), server].join("\n");
  await saveFile(`musikava-${errorsOnly ? "errors" : "logs"}-${stamp}.txt`, body);
}
