// Model-directed, session-local memory for OpenCode V2.
// Normal context receives a lightweight index of the current session memory;
// the model decides when to retrieve the full record with zhqyu_memory_read,
// and when a meaningful change is worth saving with zhqyu_memory_update.
// Memory is never injected into the native compaction request itself.

import { appendFile, mkdir, open, readdir, readFile, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const CONFIG_HOME = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
const ROOT = join(CONFIG_HOME, "opencode", "zhqyu-session-memory", "sessions");
const MAX_MEMORY = 12000;
const INJECT_MAX = MAX_MEMORY; // inject cap aligned with the storage cap
const MAX_FIELD = 3000;
// Three-layer memory:
//   1. MEMORY.md        compact state summary, injected into context
//   2. journal/*.md     append-only daily work log, never injected
//   3. read tool        date / query / section retrieval on demand
const JOURNAL_KEEP_DAYS = 30;
const JOURNAL_DAY_SOFT = 8000;
const JOURNAL_MAX_ENTRY = 4000;
const JOURNAL_MAX_SHARDS = 20;
// MEMORY.md is an outline plus a table of contents. Detail lives in the daily
// journal and is fetched on demand, so the state file stays short and cannot
// drift as a session grows.
const OUTLINE_SECTION = "大纲";
const TOC_SECTION = "目录";
const TOC_MAX_DAYS = 40;
const TOC_LINE_MAX = 200;
const TOC_ITEM_MAX = 38;
// A busy day can hold a dozen entries. The latest ones describe where the work
// actually landed, so keep those rather than the morning's first steps.
const TOC_ITEMS_PER_DAY = 5;
const INDEX_JOURNAL_FILES = 7;
const READ_DEFAULT_LIMIT = 120;
// A journal day can be far larger than the state summary, so reads get their own
// budget; search stops after this much raw text to stay responsive.
const READ_MAX_OUTPUT = 30000;
const SEARCH_MAX_BYTES = 2 * 1024 * 1024;
// Memory growth control: above SOFT_LIMIT the plugin consolidates, above
// TARGET_LIMIT results are trimmed again, and HARD_LIMIT (MAX_MEMORY) is the
// final write guard so MEMORY.md never grows without bound.
const SOFT_LIMIT = 8000;
const TARGET_LIMIT = 6000;
const SECTION_BUDGET = {
  大纲: 3000,
  目录: 4000,
};

// Hot reload creates a new module instance while the old one may still be
// alive (an SSE stream that ignores abort keeps it subscribed). Per-instance
// Maps therefore split the lock, the turn counter and the deleted set across
// several copies, which silently disables concurrency protection. Keep all
// cross-instance state in one global container keyed by plugin name.
const SHARED_KEY = Symbol.for("zhqyu.session-memory.shared");
const shared =
  globalThis[SHARED_KEY] ||
  (globalThis[SHARED_KEY] = {
    locks: new Map(),
    deleted: new Set(),
    lastMerge: new Map(),
    lastTurnAt: new Map(),
    turnCounts: new Map(),
    refreshing: new Set(),
    lastPrune: 0,
    pruneErrors: new Map(),
  });

function safeId(sessionID) {
  return Buffer.from(String(sessionID), "utf8").toString("hex");
}

function memoryPath(sessionID) {
  return join(ROOT, safeId(sessionID), "MEMORY.md");
}

// Per-session write lock. State saves and journal appends are read-modify-write,
// so a tool call and a background refresh must never interleave.
const sessionLocks = shared.locks;
// Sessions removed by session.deleted. Background refreshes check this so a late
// write cannot recreate the directory after deletion.
const deletedSessions = shared.deleted;

function isDeleted(sessionID) {
  return deletedSessions.has(safeId(sessionID));
}

// In-process queue is not enough: several opencode processes load this plugin
// and can write the same session directory. A lock file created with O_EXCL
// gives mutual exclusion across processes.
const LOCK_TIMEOUT_MS = 5000;
const LOCK_STALE_MS = 30000;

async function acquireFileLock(dir) {
  const lockPath = join(dir, ".lock");
  const started = Date.now();
  for (;;) {
    try {
      const handle = await open(lockPath, "wx", 0o600);
      try {
        await handle.writeFile(`${process.pid}`);
      } finally {
        await handle.close();
      }
      return lockPath;
    } catch (error) {
      if (error?.code !== "EEXIST") return null;
      try {
        const info = await stat(lockPath);
        // Reclaim a lock whose owner is gone right away; fall back to age for
        // pids we cannot signal (different user, recycled pid).
        let alive = true;
        try {
          const holder = Number((await readFile(lockPath, "utf8")).trim());
          if (Number.isFinite(holder) && holder > 0) {
            try {
              process.kill(holder, 0);
            } catch (probe) {
              alive = probe?.code === "EPERM";
            }
          }
        } catch {
          // Unreadable lock body: rely on age only.
        }
        if (!alive || Date.now() - info.mtimeMs > LOCK_STALE_MS) {
          await rm(lockPath, { force: true });
          continue;
        }
      } catch {
        // Lock vanished between EEXIST and stat: retry immediately.
        continue;
      }
      if (Date.now() - started > LOCK_TIMEOUT_MS) return null;
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
  }
}

// Acquiring the lock needs the directory, but a refresh that ends up writing
// nothing (empty transcript, NO_MEMORY) would leave an empty one behind. Drop
// it again when this call created it and no memory, journal or refresh marker
// was produced.
async function dropIfStillEmpty(dir) {
  const entries = await readdir(dir).catch(() => null);
  if (!entries) return;
  if (entries.some((name) => name !== ".lock")) return;
  await rmdir(dir).catch(() => {});
}

function withSessionLock(sessionID, task) {
  const key = safeId(sessionID);
  const previous = sessionLocks.get(key) || Promise.resolve();
  const run = previous.then(async () => {
    const dir = join(ROOT, key);
    const existed = await stat(dir).then(
      () => true,
      () => false,
    );
    await mkdir(dir, { recursive: true, mode: 0o700 }).catch(() => {});
    const lock = await acquireFileLock(dir).catch(() => null);
    // A missing lock means another process held it too long. Proceed anyway so
    // the session is never blocked, but leave a trace.
    if (!lock) await debugLog("lock-timeout", `${sessionID}`);
    try {
      return await task();
    } finally {
      if (lock) await rm(lock, { force: true }).catch(() => {});
      if (!existed) await dropIfStillEmpty(dir);
    }
  });
  const settled = run.then(
    () => {},
    () => {},
  );
  sessionLocks.set(key, settled);
  void settled.then(() => {
    if (sessionLocks.get(key) === settled) sessionLocks.delete(key);
  });
  return run;
}

function sessionDir(sessionID) {
  return join(ROOT, safeId(sessionID));
}

function journalDir(sessionID) {
  return join(sessionDir(sessionID), "journal");
}

// session.deleted never reaches the plugin event stream (0 occurrences in
// production), so a deleted session would otherwise keep its directory forever.
// ctx.session.get is the authoritative existence check: it resolves for live
// sessions in every project, and throws Session.NotFoundError once the session
// is gone. A network or schema failure is never treated as "deleted".
const PRUNE_INTERVAL_MS = Math.max(0, Number(process.env.ZHQYU_MEMORY_PRUNE_INTERVAL_MS ?? 60000) || 0);
const PRUNE_ERROR_LOG_MS = 60 * 60 * 1000;

function decodeSessionDir(name) {
  if (!/^[0-9a-f]+$/.test(name) || name.length % 2) return "";
  const value = Buffer.from(name, "hex").toString("utf8");
  // OpenCode session ids always look like ses_<alnum>. Anything else (a leftover
  // test directory, a hand-made folder) is not ours to inspect or delete, and
  // querying it would only produce a schema error on every pass.
  return /^ses_[0-9A-Za-z]+$/.test(value) ? value : "";
}

function isNotFoundError(error) {
  const name = String(error?.name || "");
  const status = error?.status ?? error?.response?.status;
  return name === "Session.NotFoundError" || /NotFound/i.test(name) || status === 404;
}

// Directories are created up front only so the refresh can take its lock, so an
// unproductive refresh can leave a marker-only directory behind. Reclaim it once
// the marker has expired; no memory, journal or lock can be inside by then.
async function dropStaleShell(name) {
  const dir = join(ROOT, name);
  const files = await readdir(dir).catch(() => null);
  if (!files || files.some((file) => file !== ".last-refresh")) return false;
  const info = await stat(dir).catch(() => null);
  if (!info) return false;
  if (Date.now() - info.mtimeMs < Math.max(REFRESH_GUARD_MS, 1000)) return false;
  await rm(dir, { recursive: true, force: true }).catch(() => {});
  await debugLog("shell-pruned", name);
  return true;
}

async function pruneDeletedSessions(ctx) {
  const get = ctx?.session?.get;
  if (typeof get !== "function") return 0;
  const entries = await readdir(ROOT, { withFileTypes: true }).catch(() => []);
  let removed = 0;
  let shells = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const sessionID = decodeSessionDir(entry.name);
    if (!sessionID || deletedSessions.has(entry.name)) continue;
    // A refresh that produced nothing (empty transcript, NO_MEMORY) leaves a
    // directory holding only its cross-process guard marker. Once that marker
    // is older than the guard window it no longer suppresses anything, so the
    // shell can go. Anything with real content is left to the checks below.
    if (await dropStaleShell(entry.name)) {
      shells += 1;
      continue;
    }
    try {
      await get({ sessionID });
      continue;
    } catch (error) {
      if (!isNotFoundError(error)) {
        // A directory that keeps failing (for example a leftover mock id) is
        // retried on every pass, which would otherwise flood the log.
        const key = `${entry.name}:${error?.name || "error"}`;
        const lastAt = shared.pruneErrors.get(key) || 0;
        if (Date.now() - lastAt > PRUNE_ERROR_LOG_MS) {
          if (shared.pruneErrors.size > 200) shared.pruneErrors.clear();
          shared.pruneErrors.set(key, Date.now());
          await debugLog("prune-error", `${sessionID}: ${error?.name || error}`);
        }
        continue;
      }
    }
    // Mark first so a refresh already in flight stops writing, then delete
    // under the lock so it cannot recreate the directory afterwards.
    deletedSessions.add(entry.name);
    await withSessionLock(sessionID, () => rm(sessionDir(sessionID), { recursive: true, force: true })).catch(
      () => {},
    );
    turnCounts.delete(sessionID);
    lastMerge.delete(sessionID);
    lastTurnAt.delete(sessionID);
    refreshing.delete(sessionID);
    removed += 1;
    await debugLog("session-pruned", sessionID);
  }
  if (removed) await debugLog("prune-sweep", `${removed} deleted sessions removed`);
  if (shells) await debugLog("shell-sweep", `${shells} empty shells reclaimed`);
  return removed + shells;
}

// Cheap enough to run often (one session lookup per stored directory), but
// there is no reason to walk the directory on every single step.
async function maybePruneDeleted(ctx) {
  if (!PRUNE_INTERVAL_MS) return;
  const now = Date.now();
  if (now - (shared.lastPrune || 0) < PRUNE_INTERVAL_MS) return;
  shared.lastPrune = now;
  await pruneDeletedSessions(ctx).catch(() => {});
}

function pad2(value) {
  return String(value).padStart(2, "0");
}

function dateStamp(date = new Date()) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function clockStamp(date = new Date()) {
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

function isoWeek(date) {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((d - yearStart) / 86400000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${pad2(week)}`;
}

async function loadMemory(sessionID) {
  try {
    return await readFile(memoryPath(sessionID), "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return "";
    throw error;
  }
}

async function saveMemoryUnlocked(sessionID, text) {
  if (isDeleted(sessionID)) return "";
  const dir = join(ROOT, safeId(sessionID));
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const target = memoryPath(sessionID);
  // Random suffix: pid+timestamp alone collides when two calls land in the
  // same millisecond, and the loser then fails rename() with ENOENT.
  const temporary = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 10)}.tmp`;
  try {
    await writeFile(temporary, sanitizeText(text).slice(0, MAX_MEMORY), { encoding: "utf8", mode: 0o600 });
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
  return target;
}

async function saveMemory(sessionID, text) {
  if (isDeleted(sessionID)) return "";
  return withSessionLock(sessionID, () => saveMemoryUnlocked(sessionID, text));
}

const JOURNAL_NAME = /^(\d{4}-\d{2}-\d{2}(-\d+)?|\d{4}-W\d{2})\.md$/;

// Weekly digests first, then daily files, then shards of the same day in
// numeric order. Plain string order puts "2026-11-23-2.md" before
// "2026-11-23.md" because '-' sorts below '.', which reverses a day's shards.
function journalSortKey(name) {
  const week = /^(\d{4})-W(\d{2})\.md$/.exec(name);
  if (week) return { rank: 0, day: `${week[1]}-W${week[2]}`, shard: 0 };
  const daily = /^(\d{4}-\d{2}-\d{2})(?:-(\d+))?\.md$/.exec(name);
  if (!daily) return { rank: 2, day: name, shard: 0 };
  return { rank: 1, day: daily[1], shard: Number(daily[2] || 1) };
}

async function listJournalFiles(sessionID) {
  try {
    const names = await readdir(journalDir(sessionID));
    return names
      .filter((name) => JOURNAL_NAME.test(name))
      .sort((a, b) => {
        const ka = journalSortKey(a);
        const kb = journalSortKey(b);
        return ka.rank - kb.rank || (ka.day < kb.day ? -1 : ka.day > kb.day ? 1 : 0) || ka.shard - kb.shard;
      });
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
}

// Only a missing file counts as empty. Other IO errors must not be mistaken for
// an empty file, otherwise a failed read would overwrite real content.
async function readTextOrEmpty(path) {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return "";
    throw error;
  }
}

// Append-only daily log. A day is split into extra shards once it grows past
// JOURNAL_DAY_SOFT, so a single file never becomes unreadable.
async function appendJournalUnlocked(sessionID, entry) {
  const body = sanitizeText(String(entry ?? "").trim()).slice(0, JOURNAL_MAX_ENTRY);
  if (!body || isDeleted(sessionID)) return "";
  {
    const dir = journalDir(sessionID);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const day = dateStamp();
    const block = body.startsWith("##") ? body.trimEnd() : `## ${clockStamp()}\n${body}`;
    for (let index = 1; index <= JOURNAL_MAX_SHARDS; index += 1) {
      const target = join(dir, index === 1 ? `${day}.md` : `${day}-${index}.md`);
      const existing = await readTextOrEmpty(target);
      const full = existing.length + block.length > JOURNAL_DAY_SOFT;
      if (existing && full) {
        if (index < JOURNAL_MAX_SHARDS) continue;
        await debugLog("journal-shard-full", `${day} all ${JOURNAL_MAX_SHARDS} shards full`);
        return "";
      }
      const header = existing ? "" : `# ${day} 工作日志\n\n`;
      await writeFile(target, `${existing}${header}${block}\n\n`, { encoding: "utf8", mode: 0o600 });
      return target;
    }
    return "";
  }
}

async function appendJournal(sessionID, entry) {
  if (isDeleted(sessionID)) return "";
  return withSessionLock(sessionID, () => appendJournalUnlocked(sessionID, entry));
}

// Days older than JOURNAL_KEEP_DAYS collapse into one weekly digest file.
const lastMerge = shared.lastMerge;

async function mergeOldJournalUnlocked(sessionID) {
  {
    const now = Date.now();
    if ((lastMerge.get(sessionID) || 0) > now - 3600000) return;
    if (lastMerge.size > 500) lastMerge.delete(lastMerge.keys().next().value);
    lastMerge.set(sessionID, now);
    const files = await listJournalFiles(sessionID);
    if (!files.length) return;
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - JOURNAL_KEEP_DAYS);
    const limit = dateStamp(cutoff);
    const groups = new Map();
    for (const name of files) {
      const day = name.slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day >= limit) continue;
      const [year, month, date] = day.split("-").map(Number);
      const week = isoWeek(new Date(year, month - 1, date));
      if (!groups.has(week)) groups.set(week, []);
      groups.get(week).push(name);
    }
    if (!groups.size) return;
    const dir = journalDir(sessionID);
    let merged = 0;
    for (const [week, names] of groups) {
      const target = join(dir, `${week}.md`);
      let text = await readTextOrEmpty(target).catch(() => `# ${week} 周摘要\n\n`);
      let complete = true;
      for (const name of names.slice().sort()) {
        try {
          const content = await readTextOrEmpty(join(dir, name));
          if (content) text += `${content.trimEnd()}\n\n`;
        } catch (error) {
          complete = false;
          await debugLog("journal-merge-read-failed", `${name}: ${error?.message || error}`);
        }
      }
      await writeFile(target, text, { encoding: "utf8", mode: 0o600 });
      if (!complete) {
        await debugLog("journal-merge-kept", `${week}: kept ${names.length} daily files`);
        continue;
      }
      for (const name of names) await rm(join(dir, name), { force: true });
      merged += names.length;
    }
    await debugLog("journal-merged", `${merged} files into ${groups.size} weeks`);
  }
}

async function mergeOldJournal(sessionID) {
  if (isDeleted(sessionID)) return;
  return withSessionLock(sessionID, () => mergeOldJournalUnlocked(sessionID));
}

// Compact catalog shown in context: newest days first, with entry counts.
async function journalIndex(sessionID) {
  const files = (await listJournalFiles(sessionID)).slice(-INDEX_JOURNAL_FILES).reverse();
  const parts = [];
  for (const name of files) {
    const content = await readFile(join(journalDir(sessionID), name), "utf8").catch(() => "");
    const count = (content.match(/^## /gm) || []).length;
    parts.push(`${name.replace(/\.md$/, "")}(${count})`);
  }
  return parts.join(" ");
}

async function resolveJournalDay(sessionID, value) {
  const raw = String(value || "").trim();
  const files = await listJournalFiles(sessionID);
  if (!files.length) return [];
  if (/^today$/i.test(raw)) return files.filter((name) => name.startsWith(dateStamp()));
  if (/^(latest|now|last)$/i.test(raw)) {
    const days = files.filter((name) => /^\d{4}-\d{2}-\d{2}/.test(name));
    const pool = days.length ? days : files;
    const newest = pool[pool.length - 1].slice(0, 10);
    return files.filter((name) => name.startsWith(newest));
  }
  if (/^\d{4}-W\d{2}$/i.test(raw)) return files.filter((name) => name.toLowerCase().startsWith(raw.toLowerCase()));
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return files.filter((name) => name.startsWith(raw));
  if (/^\d{1,2}-\d{1,2}$/.test(raw)) {
    const [month, date] = raw.split("-").map(Number);
    const day = `${new Date().getFullYear()}-${pad2(month)}-${pad2(date)}`;
    return files.filter((name) => name.startsWith(day));
  }
  return files.filter((name) => name.toLowerCase().includes(raw.toLowerCase()));
}

// Grep across the state summary and every journal shard, one line of context.
async function searchMemory(sessionID, memory, query, limit) {
  const needle = String(query || "").trim().toLowerCase();
  if (!needle) return "Empty query.";
  const hits = [];
  const collect = (label, text) => {
    const lines = String(text || "").split("\n");
    for (let i = 0; i < lines.length && hits.length < limit; i += 1) {
      if (!lines[i].toLowerCase().includes(needle)) continue;
      const before = i > 0 ? lines[i - 1].trim() : "";
      const after = i + 1 < lines.length ? lines[i + 1].trim() : "";
      hits.push([`[${label}]`, before, lines[i].trim(), after].filter(Boolean).join("\n"));
    }
  };
  if (memory) collect("MEMORY.md", memory);
  let scanned = memory.length;
  for (const name of (await listJournalFiles(sessionID)).reverse()) {
    if (hits.length >= limit || scanned >= SEARCH_MAX_BYTES) break;
    const content = await readFile(join(journalDir(sessionID), name), "utf8").catch(() => "");
    scanned += content.length;
    collect(`journal/${name}`, content);
  }
  if (!hits.length) return `No memory or journal lines matched ${JSON.stringify(query)}.`;
  const capped = scanned >= SEARCH_MAX_BYTES ? "\n[search stopped at the 2MB scan budget; narrow the query or read a specific date]" : "";
  return `${hits.join("\n---\n").slice(0, READ_MAX_OUTPUT)}${capped}`;
}

function field(value, fallback = "无") {
  if (Array.isArray(value)) return value.map((item) => String(item)).join("\n- ").slice(0, MAX_FIELD) || fallback;
  return String(value ?? "").trim().slice(0, MAX_FIELD) || fallback;
}

function renderMemory(input, toc = "") {
  return [
    "# Session Memory",
    "",
    "> Model-maintained summary for THIS session only. Do not record ordinary conversation.",
    "",
    `## ${OUTLINE_SECTION}`,
    field(input.outline),
    "",
    `## ${TOC_SECTION}`,
    toc.trim() || "- （暂无日志）",
    "",
  ].join("\n") + "\n";
}

// A heading that is only a clock time carries no meaning, so fall back to the
// first sentence of its body.
// A model occasionally writes a literal "\n" inside the journal string, which
// turns a whole entry into one long heading line.
// A bare filler word carries no information, and models often decorate it
// ("当前阶段概括", "本轮总结") instead of writing a real title. Strip the
// qualifiers; a title with actual content ("9 模块 PPT 验收总结") still passes.
const FILLER_QUALIFIER = /^(?:当前|本轮|本次|这次|本阶段|阶段|整体|最终|最后|今日|今天|工作|任务|最新|以上)+$/;
const FILLER_WORD = /^(?:概括|总结|摘要|日志|工作日志|记录|更新|进展|小结|汇总)$/;
function isFillerHeading(text) {
  const value = String(text || "").trim();
  if (!value) return false;
  if (FILLER_WORD.test(value)) return true;
  for (const word of ["概括", "总结", "摘要", "日志", "记录", "更新", "进展", "小结", "汇总"]) {
    if (!value.endsWith(word)) continue;
    const rest = value.slice(0, -word.length).trim();
    return Boolean(rest) && FILLER_QUALIFIER.test(rest);
  }
  return false;
}
// Internal migration entry, not a day's work.
const ARCHIVE_ENTRY = /^迁移前的状态摘要$/;

function summarizeJournalBlock(block) {
  const normalized = block.replace(/\\n/g, "\n");
  const newline = normalized.indexOf("\n");
  const head = (newline === -1 ? normalized : normalized.slice(0, newline)).trim();
  const body = newline === -1 ? "" : normalized.slice(newline + 1).trim();
  const firstBodyLine = () => (body.split("\n").find((line) => line.trim()) || "").replace(/^[-*]\s*/, "");
  const clock = head.match(/^(\d{1,2}:\d{2})\s*(.*)$/);
  // The date already leads the TOC line, so drop the clock prefix and keep the
  // readable label. A heading that is only a clock time, or a filler word like
  // "概括", falls back to the first sentence of its body.
  let text;
  if (clock) {
    const label = clock[2].trim();
    text = label && !isFillerHeading(label) ? label : firstBodyLine();
  } else {
    text = isFillerHeading(head) ? firstBodyLine() : head;
  }
  return text
    .replace(/\s+/g, " ")
    .replace(/^\d{4}-\d{2}-\d{2}[：:\s]\s*/, "")
    .replace(/[。.；;]+$/, "")
    .trim();
}

// One table-of-contents line per journal day, newest last. Generated from the
// journal itself, so the TOC can never drift or be rewritten by the model.
async function buildJournalIndex(sessionID) {
  const files = (await listJournalFiles(sessionID)).slice(-TOC_MAX_DAYS);
  const lines = [];
  for (const name of files) {
    const content = await readTextOrEmpty(join(journalDir(sessionID), name)).catch(() => "");
    if (!content) continue;
    const items = [];
    for (const block of content.split(/^## /m).slice(1)) {
      const text = summarizeJournalBlock(block);
      if (text && !ARCHIVE_ENTRY.test(text) && !items.includes(text)) items.push(text);
    }
    if (!items.length) continue;
    const day = name.replace(/\.md$/, "");
    // Clip each item before joining, otherwise a long first entry eats the
    // whole line and later entries never show up.
    const picked = items.length > TOC_ITEMS_PER_DAY ? items.slice(-TOC_ITEMS_PER_DAY) : items;
    const clipped = picked.map((item) => (item.length > TOC_ITEM_MAX ? `${item.slice(0, TOC_ITEM_MAX)}…` : item));
    const summary = clipped.join("；");
    const trimmed = summary.length > TOC_LINE_MAX ? `${summary.slice(0, TOC_LINE_MAX)}…` : summary;
    lines.push(`- ${day} | ${trimmed}`);
  }
  return lines.join("\n");
}

const SECTIONS = [OUTLINE_SECTION, TOC_SECTION];

function parseSections(memory) {
  const result = {};
  for (const part of String(memory || "").split(/^## /m).slice(1)) {
    const breakAt = part.indexOf("\n");
    const name = (breakAt === -1 ? part : part.slice(0, breakAt)).trim();
    const body = breakAt === -1 ? "" : part.slice(breakAt + 1).trim();
    if (name) result[name] = body;
  }
  return result;
}

function textOfPart(part) {
  if (!part || typeof part !== "object") return typeof part === "string" ? part : "";
  if (typeof part.text === "string") return part.text;
  if (typeof part.content === "string") return part.content;
  if (["tool", "tool-call", "tool_use"].includes(part.type)) {
    const input = part.input ?? part.args ?? part.arguments;
    const name = part.name ?? part.tool ?? "";
    return `tool ${name} ${input === undefined ? "" : JSON.stringify(input).slice(0, 600)}`.trim();
  }
  if (["tool-result", "tool_result"].includes(part.type)) {
    const output = part.result ?? part.output ?? part.content;
    const text = typeof output === "string" ? output : JSON.stringify(output ?? "");
    return `result ${text.slice(0, 800)}`.trim();
  }
  return "";
}

function textOfMessage(item) {
  const parts = Array.isArray(item?.parts) ? item.parts : Array.isArray(item?.content) ? item.content : [];
  if (!parts.length) return typeof item?.text === "string" ? item.text : "";
  return parts.map(textOfPart).filter(Boolean).join(" ");
}

function transcriptOf(messages) {
  if (!Array.isArray(messages)) return "";
  return messages.map((item) => {
    const info = item?.info || item || {};
    const text = textOfMessage(item).replace(/\s+/g, " ").trim();
    if (!text) return "";
    return `${info.role || item?.role || "unknown"}: ${text}`;
  }).filter(Boolean).join("\n").slice(-24000);
}

const LOG_ROOT = join(CONFIG_HOME, "opencode", "zhqyu-session-memory", "logs");
const LOG_FILE = join(LOG_ROOT, "compaction.log");
const MAX_LOG_BYTES = 512 * 1024;

// Hard redaction applied to everything that is persisted or sent to a model.
// Prompt instructions still matter, but this is the last line of defence.
const SECRET_PATTERNS = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[REDACTED PRIVATE KEY]"],
  [/\b(?:sk|pk|rk|ghp|gho|ghu|ghs|ghr|github_pat|xoxb|xoxp|xoxa|AKIA|ASIA)[-_A-Za-z0-9]{8,}/g, "[REDACTED]"],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [REDACTED]"],
  [/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/gi, "$1[REDACTED]@"],
  [/((?:password|passwd|pwd|token|secret|api[_-]?key|access[_-]?key|private[_-]?key|密码|口令|账号)\s*["']?\s*[:：=]\s*)("[^"]*"|'[^']*'|[^\s,;}\]]{3,})/gi, "$1[REDACTED]"],
];

function sanitizeText(text) {
  let out = String(text ?? "");
  for (const [pattern, replacement] of SECRET_PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

function scrub(text) {
  return sanitizeText(text).replace(/\s+/g, " ").slice(0, 300);
}

// Diagnostics only: stage names and scrubbed error text, never transcript content.
let logWrites = 0;

async function debugLog(stage, detail = "") {
  try {
    await mkdir(LOG_ROOT, { recursive: true, mode: 0o700 });
    // Include the pid: several opencode processes load this plugin and each
    // keeps its own in-process state, so attribution matters when diagnosing.
    const line = `${new Date().toISOString()} [${process.pid}] ${stage}${detail ? ` ${scrub(detail)}` : ""}\n`;
    // appendFile keeps concurrent diagnostics from overwriting each other.
    await appendFile(LOG_FILE, line, { encoding: "utf8", mode: 0o600 });
    logWrites += 1;
    if (logWrites % 200 === 0) {
      const existing = await readFile(LOG_FILE, "utf8").catch(() => "");
      if (existing.length > MAX_LOG_BYTES) {
        await writeFile(LOG_FILE, existing.slice(-MAX_LOG_BYTES / 2), { encoding: "utf8", mode: 0o600 });
      }
    }
  } catch {
    // Diagnostics must never affect compaction.
  }
}

function trimSections(memory) {
  const sections = parseSections(memory);
  const parts = ["# Session Memory", "", "> Model-maintained summary for THIS session only. Do not record ordinary conversation.", ""];
  for (const name of SECTIONS) {
    const body = sections[name];
    if (!body) continue;
    const budget = SECTION_BUDGET[name] ?? 900;
    const kept = body.length > budget ? `${body.slice(0, budget).trimEnd()} …[trimmed]` : body;
    parts.push(`## ${name}`, kept, "");
  }
  return parts.join("\n") + "\n";
}

async function compactMemory(ctx, source) {
  const generate = ctx?.generate?.text;
  if (typeof generate !== "function") return "";
  const prompt = `Condense this session memory file. Keep the exact same level-2 headings (${SECTIONS.join(", ")}). Keep the outline complete but short, and keep the table of contents at one line per day, dropping the oldest days first. Never invent new facts, never include secrets. Return only the Markdown file, under ${TARGET_LIMIT} characters total.

${source}`;
  try {
    let model;
    const selected = await ctx?.model?.default?.();
    if (selected?.providerID && selected?.modelID) model = { providerID: selected.providerID, id: selected.modelID };
    let result;
    try {
      result = await generateWithTimeout(generate, model ? { model, prompt } : { prompt }, 45000);
    } catch (error) {
      await debugLog("compact-failed", `${model ? `${model.providerID}/${model.id}` : "default"}: ${error?.message || error}`);
      if (!model) return "";
      result = await generateWithTimeout(generate, { prompt }, 45000);
    }
    const text = String(typeof result === "string" ? result : result?.text ?? result?.data?.text ?? "").trim();
    if (!text.includes(`## ${OUTLINE_SECTION}`)) {
      await debugLog("compact-unparsed", text.slice(0, 160));
      return "";
    }
    return text.length < source.length ? `${text}\n` : "";
  } catch (error) {
    await debugLog("compact-failed", error?.message || error);
    return "";
  }
}

async function persistMemoryUnlocked(ctx, sessionID, rendered) {
  let text = rendered;
  if (text.length > SOFT_LIMIT) {
    const compacted = await compactMemory(ctx, text);
    if (compacted) {
      text = compacted;
      await debugLog("compacted", `${rendered.length}->${text.length}`);
    } else {
      text = trimSections(text);
      await debugLog("trimmed", `${rendered.length}->${text.length}`);
    }
  }
  // Never let the hard limit cut through Markdown: trim by section instead.
  if (text.length > MAX_MEMORY) {
    text = trimSections(text);
    await debugLog("hard-trimmed", `${rendered.length}->${text.length}`);
  }
  text = sanitizeText(text);
  await saveMemoryUnlocked(sessionID, text);
  return text;
}

async function saveMemorySmart(ctx, sessionID, rendered) {
  if (isDeleted(sessionID)) return "";
  return withSessionLock(sessionID, () => persistMemoryUnlocked(ctx, sessionID, rendered));
}

function usageNote(text) {
  const percent = Math.round((text.length / MAX_MEMORY) * 100);
  return `Memory usage: ${text.length}/${MAX_MEMORY} characters (${percent}%).`;
}

function messageListOf(value) {
  if (Array.isArray(value)) return value;
  if (Array.isArray(value?.messages)) return value.messages;
  if (Array.isArray(value?.data?.messages)) return value.data.messages;
  if (Array.isArray(value?.data)) return value.data;
  return [];
}

function parseGeneratedMemory(value) {
  const raw = String(value || "").trim();
  if (!raw || /^NO_MEMORY\b/i.test(raw)) return null;
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidates = [fenced?.[1], raw];
  const firstBrace = raw.indexOf("{");
  const lastBrace = raw.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) candidates.push(raw.slice(firstBrace, lastBrace + 1));
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      const parsed = JSON.parse(candidate.trim());
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || parsed.noMemory === true) continue;
      // Accept an older model reply that still uses goal/currentStatus: fold it
      // into the outline instead of discarding a usable summary.
      if (typeof parsed.outline !== "string" && (typeof parsed.goal === "string" || typeof parsed.currentStatus === "string")) {
        parsed.outline = [parsed.goal, parsed.currentStatus].filter((part) => typeof part === "string" && part.trim()).join(" ");
      }
      const known = ["outline", "journal"];
      if (!known.some((key) => typeof parsed[key] === "string" && parsed[key].trim())) continue;
      return parsed;
    } catch {
      // Try the next candidate.
    }
  }
  return null;
}

async function generateWithTimeout(generate, payload, timeoutMs) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve(generate(payload)),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`generate timeout after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function collectTranscript(ctx, event, sessionID) {
  const direct = transcriptOf(event?.messages);
  if (direct) return { transcript: direct, source: "event.messages" };
  const reader = ctx?.session?.context;
  if (typeof reader !== "function") return { transcript: "", source: "none" };
  try {
    const active = messageListOf(await reader({ sessionID }));
    const transcript = transcriptOf(active);
    return { transcript, source: transcript ? "session.context" : "session.context-empty" };
  } catch (error) {
    return { transcript: "", source: `session.context-error: ${error?.message || error}` };
  }
}

// ctx.model.default() is observed to return { location, data: { id, modelID,
// providerID, name, package, settings } }. Accept both that wrapped shape and a
// flat { providerID, modelID } so a runtime change cannot silently disable the
// explicit model path.
function modelFields(value) {
  if (!value || typeof value !== "object") return {};
  const providerID = value.providerID || value.provider?.id || value.provider;
  const modelID = value.modelID || value.model?.id || value.model || value.id;
  return typeof providerID === "string" && typeof modelID === "string"
    ? { providerID, modelID }
    : {};
}

function resolveModelRef(selected) {
  if (!selected || typeof selected !== "object") return null;
  const flat = modelFields(selected);
  const wrapped = modelFields(selected.data);
  const ref = flat.providerID && flat.modelID ? flat : wrapped;
  if (!ref.providerID || !ref.modelID) return null;
  return { providerID: ref.providerID, id: ref.modelID };
}

async function refreshMemory(ctx, sessionID, messages, stage) {
  const generate = ctx?.generate?.text;
  if (!sessionID) {
    await debugLog("skip", `${stage}: no sessionID`);
    return;
  }
  if (typeof generate !== "function") {
    await debugLog("skip", `${stage}: ctx.generate.text unavailable`);
    return;
  }
  if (isDeleted(sessionID)) {
    await debugLog("skip", `${stage}: session already deleted`);
    return;
  }

  // Reconcile stored directories even when this refresh ends up skipping; the
  // call throttles itself and never blocks this session's write.
  void maybePruneDeleted(ctx);

  // Hold the session lock across read -> model -> write. Without it two
  // refreshes (or a refresh and a tool update) can each build on an older
  // snapshot and the later write silently drops the other's changes.
  await withSessionLock(sessionID, async () => {
    if (isDeleted(sessionID)) return;
    const { transcript, source } = await collectTranscript(ctx, { messages }, sessionID);
    if (!transcript) {
      await debugLog("skip", `${stage}: empty transcript (${source})`);
      return;
    }

    const previous = await loadMemory(sessionID).catch(() => "");
    const prompt = `You are the session-memory curator. Decide whether this session contains durable information worth keeping after context compaction. Return exactly NO_MEMORY if not. Otherwise return ONLY a JSON object with these string fields: outline, and optionally journal.

"outline" is the whole-session outline: what this session is about and where it stands. It must stay stable. Rewrite it only when the session's subject genuinely changed, and never replace an already finished deliverable with the current step's detail. If the existing outline already covers the session, return it unchanged.

"journal" is one append-only entry for today. Start with '## HH:MM <a concrete title of what this entry did>', for example '## 17:27 Rebuilt acceptance package and generated the bound PDF'. Never use a filler heading such as "summary" or "update", and never make the heading a whole paragraph: that heading becomes the table-of-contents line for this day. Then bullets: what was actually done, file paths and their state, commands that worked, reusable lessons, environment findings. Omit it when nothing durable happened.

Do not quote raw conversation. Never include passwords, API keys, tokens, cookies, or other secrets; replace them with [REDACTED]. Keep the outline under 500 characters: it is an outline of the whole session, not a summary of the latest work.

Existing session memory:
${sanitizeText(previous).slice(0, 9000) || "(none)"}

New transcript:
${sanitizeText(transcript)}`;

    let model;
    try {
      const selected = await ctx?.model?.default?.();
      model = resolveModelRef(selected);
      if (selected && !model) {
        // Log only the shape, never the full object: settings may hold credentials.
        await debugLog(
          "model-shape",
          `keys=${Object.keys(selected).join(",")} dataKeys=${
            selected?.data && typeof selected.data === "object" ? Object.keys(selected.data).join(",") : "-"
          }`,
        );
      }
    } catch (error) {
      await debugLog("model-default-failed", `${stage}: ${error?.message || error}`);
    }

    let result;
    let usedModel = model ? `${model.providerID}/${model.id}` : "default";
    try {
      result = await generateWithTimeout(generate, model ? { model, prompt } : { prompt }, 60000);
    } catch (error) {
      await debugLog("generate-failed", `${stage} ${usedModel}: ${error?.message || error}`);
      if (model) {
        usedModel = "default-retry";
        try {
          result = await generateWithTimeout(generate, { prompt }, 60000);
        } catch (retryError) {
          await debugLog("generate-retry-failed", `${stage}: ${retryError?.message || retryError}`);
          return;
        }
      } else {
        return;
      }
    }

    const rawText = typeof result === "string" ? result : result?.text ?? result?.data?.text ?? "";
    if (!rawText) {
      await debugLog("empty-output", `${stage} ${usedModel} (${source})`);
      return;
    }
    if (/^\s*NO_MEMORY\b/i.test(String(rawText))) {
      await debugLog("no-memory", `${stage} ${usedModel} (${source})`);
      return;
    }
    const summary = parseGeneratedMemory(rawText);
    if (!summary) {
      await debugLog("unparsed-output", `${stage}: ${String(rawText).slice(0, 200)}`);
      return;
    }
    try {
      // Merge onto the stored state: if the model omits the outline, keep the
      // previous text instead of overwriting it with the "无" placeholder.
      const merged = mergeFields(previous, summary);
      // An old eight-section file is archived before it is replaced, so the
      // detail it held is still reachable through the journal.
      if (merged.legacyArchive) {
        await appendJournalUnlocked(sessionID, `## 迁移前的状态摘要\n${merged.legacyArchive}`).catch(() => {});
      }
      if (typeof summary.journal === "string" && summary.journal.trim()) {
        await appendJournalUnlocked(sessionID, summary.journal).catch(() => {});
        await mergeOldJournalUnlocked(sessionID).catch(() => {});
      }
      const toc = await buildJournalIndex(sessionID).catch(() => "");
      const saved = await persistMemoryUnlocked(ctx, sessionID, renderMemory(merged, toc));
      await debugLog("saved", `${stage} ${usedModel} (${source}) ${saved.length} chars via ${Object.keys(summary).join(",")}`);
    } catch (error) {
      await debugLog("save-failed", `${stage}: ${error?.message || error}`);
    }
  });
}

async function refreshFromCompaction(ctx, event) {
  await refreshMemory(ctx, event?.sessionID, event?.messages, "compaction");
}

// Turn-based safety net: when the model forgets to call zhqyu_memory_update,
// consolidate every TURN_INTERVAL finished turns if the session did real work.
// Set ZHQYU_MEMORY_TURNS=0 to disable. One refresh per session at a time.
const TURN_INTERVAL = Math.max(0, Number(process.env.ZHQYU_MEMORY_TURNS ?? 6) || 0);
// session.idle is a TUI-layer event and never reaches the plugin event stream.
// A finished step is the closest server-side signal, but one exchange emits
// several steps, so collapse everything inside this window into one turn.
const TURN_WINDOW_MS = Math.max(0, Number(process.env.ZHQYU_MEMORY_TURN_WINDOW_MS ?? 60000) || 0);
// Two opencode processes each count turns for the same session, so the same
// exchange can trigger a refresh twice. A marker file shared through the
// session directory lets either process see that the other just refreshed.
const REFRESH_GUARD_MS = Math.max(0, Number(process.env.ZHQYU_MEMORY_REFRESH_GUARD_MS ?? 300000) || 0);
const lastTurnAt = shared.lastTurnAt;
const turnCounts = shared.turnCounts;
const refreshing = shared.refreshing;

function recentHasWork(messages) {
  if (!Array.isArray(messages) || !messages.length) return false;
  return messages.slice(-12).some((item) => {
    const parts = Array.isArray(item?.parts) ? item.parts : Array.isArray(item?.content) ? item.content : [];
    return parts.some((part) => ["tool", "tool-call", "tool_use", "tool-result"].includes(part?.type));
  });
}

// Cross-process guard. The marker lives beside the memory files, so it is
// shared by every opencode process instead of only the one that wrote it.
async function recentlyRefreshed(sessionID) {
  if (!REFRESH_GUARD_MS) return false;
  try {
    const info = await stat(join(ROOT, safeId(sessionID), ".last-refresh"));
    return Date.now() - info.mtimeMs < REFRESH_GUARD_MS;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    return false;
  }
}

async function markRefreshed(sessionID) {
  if (!REFRESH_GUARD_MS) return;
  try {
    const dir = join(ROOT, safeId(sessionID));
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(join(dir, ".last-refresh"), `${process.pid} ${Date.now()}`, { encoding: "utf8", mode: 0o600 });
  } catch (error) {
    await debugLog("refresh-marker-failed", `${sessionID}: ${error?.message || error}`);
  }
}

// Count one exchange per window, then hand off to the existing turn counter.
async function noteTurnActivity(ctx, sessionID) {
  if (!TURN_INTERVAL || !sessionID) return;
  // Any activity is a good moment to notice a session deleted since the last
  // check; the function throttles itself.
  void maybePruneDeleted(ctx);
  const now = Date.now();
  if (now - (lastTurnAt.get(sessionID) || 0) < TURN_WINDOW_MS) return;
  if (lastTurnAt.size > 500) lastTurnAt.delete(lastTurnAt.keys().next().value);
  lastTurnAt.set(sessionID, now);
  // Skip when another process refreshed this session very recently: without
  // this, both processes run their own six-turn counter and consolidate twice.
  if (await recentlyRefreshed(sessionID)) {
    await debugLog("turn-skip", `${sessionID} refreshed by another process`);
    return;
  }
  await markRefreshed(sessionID);
  void refreshOnIdle(ctx, sessionID);
}

async function refreshOnIdle(ctx, sessionID) {  if (!TURN_INTERVAL || !sessionID) return;
  // Drop the oldest entry instead of growing without bound when delete events
  // are missed or the service runs for a long time.
  if (turnCounts.size > 500) turnCounts.delete(turnCounts.keys().next().value);
  const turns = (turnCounts.get(sessionID) || 0) + 1;
  if (turns < TURN_INTERVAL) {
    turnCounts.set(sessionID, turns);
    await debugLog("turn-tick", `${sessionID} ${turns}/${TURN_INTERVAL}`);
    return;
  }
  turnCounts.set(sessionID, 0);
  await debugLog("turn-trigger", `${sessionID} reached ${TURN_INTERVAL}`);
  if (refreshing.has(sessionID)) return;
  refreshing.add(sessionID);
  try {
    const reader = ctx?.session?.context;
    const active = typeof reader === "function" ? messageListOf(await reader({ sessionID }).catch(() => [])) : [];
    if (!recentHasWork(active)) {
      await debugLog("turn-skip", `no tool activity in last turns`);
      return;
    }
    await refreshMemory(ctx, sessionID, [], "turn");
  } catch (error) {
    await debugLog("turn-failed", error?.message || error);
  } finally {
    refreshing.delete(sessionID);
  }
}

const MEMORY_RULES = `Session memory rules:
- This is memory for the current session only.
- MEMORY.md is an outline plus a table of contents. The outline says what this whole session is about; the contents list one line per journal day. Detail — file paths, decisions, commands, constraints, validation — lives in the daily journal, not here.
- Call zhqyu_memory_read with date="YYYY-MM-DD" (or "latest") to read a day, or query="keyword" to search all of it, before relying on exact prior detail.
- Keep the outline stable. It describes the whole session, not the current step: do not overwrite it with today's detail, and keep finished deliverables in it.
- Call zhqyu_memory_update only for meaningful durable changes: "outline" to correct the big picture, "journal" to append today's detail.
- A journal entry starts with a '## HH:MM 概括' heading; that heading becomes the contents line for the day.
- Do not save ordinary questions, greetings, transient reasoning, or duplicate information.
- Keep the whole memory under ${SOFT_LIMIT} characters. When usage is above 80%, shorten the outline and drop the oldest contents lines.`;

const FIELD_KEYS = ["outline"];

// Layouts that predate outline/TOC. A session written by an older version still
// carries these, so read them once: goal+status become the outline and the rest
// is archived into the journal instead of being silently dropped.
const LEGACY_ORDER = [
  "Goal",
  "Current status",
  "Decisions",
  "Files",
  "Constraints",
  "Open questions",
  "Next steps",
  "Validation",
];

function readLegacyState(memory) {
  const sections = parseSections(memory);
  if (sections[OUTLINE_SECTION] || sections[TOC_SECTION]) return null;
  if (!LEGACY_ORDER.some((name) => sections[name])) return null;
  const goal = (sections.Goal || "").trim();
  const status = (sections["Current status"] || "").trim();
  // Goal is already an outline. Only when it is too terse does the status add
  // the missing context; otherwise the status is progress detail and belongs in
  // the journal with the rest.
  const outline = (goal.length >= 20 ? goal : [goal, status].filter(Boolean).join(" ")).slice(0, 800);
  const archive = LEGACY_ORDER.filter((name) => sections[name] && name !== "Goal")
    .map((name) => `### ${name}\n${sections[name]}`)
    .join("\n\n");
  return { outline, archive };
}

// The outline is the only model-owned field. It is deliberately sticky: an
// omitted outline keeps the stored one, because a long session's subject does
// not change every turn and rewriting it is exactly how goals get lost.
function mergeFields(memory, input) {
  const stored = parseSections(memory);
  const legacy = readLegacyState(memory);
  const next = typeof input?.outline === "string" ? input.outline : "";
  const outline = next || stored[OUTLINE_SECTION] || legacy?.outline || "";
  return { outline, legacyArchive: legacy?.archive || "" };
}

const TOOL_INPUT = {
  type: "object",
  properties: {
    outline: {
      type: "string",
      description:
        "整个会话的大纲，控制在 500 字以内：这个会话在做什么、做到哪一步（已完成/进行中/受阻）。只在会话主题真正改变时改写，否则保留原文——不要用当前这一步的细节覆盖整本书的主线。",
    },
    journal: {
      type: "string",
      description:
        "可选，追加到今天的工作日志。第一行写成 `## HH:MM <这条日志的实际标题>`，例如 `## 17:27 重组验收材料并生成合订本`——标题要写具体做了什么，不要只写「概括」「总结」这类空词，也不要写成超长句子。这一行会成为主记忆目录里当天的条目。随后用条目写清做了什么、文件路径、可用的命令和可复用的经验。不要写原始对话或凭据。",
    },
  },
  required: ["outline"],
  additionalProperties: false,
};

const READ_INPUT = {
  type: "object",
  properties: {
    section: {
      type: "string",
      description: `Optional section of the state summary: ${SECTIONS.join(", ")}`,
    },
    date: {
      type: "string",
      description: 'Optional journal day to read in full: "2026-11-17", "11-17", "today", "latest", or a week like "2026-W46".',
    },
    query: {
      type: "string",
      description:
        "Optional case-insensitive keyword. Searches the state summary and every journal day, returning each match with one line of surrounding context.",
    },
    limit: {
      type: "number",
      description: `Maximum number of result lines for query searches. Default ${READ_DEFAULT_LIMIT}.`,
    },
  },
  additionalProperties: false,
};

export default {
  id: "zhqyu-session-memory",
  async setup(ctx) {
    const registrations = [];
    const controller = new AbortController();
    // Set on dispose. The SSE stream may ignore abort, so every handler checks
    // this flag instead of relying on the stream actually stopping.
    let disposed = false;

    if (ctx?.session?.hook) {
      const contextRegistration = await ctx.session.hook("context", async (event) => {
        const sessionID = event?.sessionID;
        if (!sessionID) return;
        const memory = await loadMemory(sessionID).catch(() => "");
        const journal = await journalIndex(sessionID).catch(() => "");
        const turns = turnCounts.get(sessionID) || 0;
        const nudge =
          TURN_INTERVAL && turns >= Math.max(1, Math.ceil(TURN_INTERVAL / 2))
            ? `\nTurns since last memory write: ${turns}. If this turn changed goals, decisions, files, next steps or validation, call zhqyu_memory_update before continuing.`
            : "";
        const journalLine = journal
          ? `\nJournal: ${journal} (newest first; zhqyu_memory_read with date="YYYY-MM-DD" or "latest" to load a day)`
          : "";
        // Inject the full state, not a truncated index: a model that only sees
        // the first 120 characters of a section rewrites that section from the
        // fragment and silently drops the rest.
        const injected =
          memory.length > INJECT_MAX
            ? `${memory.slice(0, INJECT_MAX)}\n[state truncated at ${INJECT_MAX} chars; use zhqyu_memory_read for the rest]`
            : memory;
        const text = memory
          ? `${MEMORY_RULES}\n\n${usageNote(memory)}\n\nSession memory (THIS session only):\n${injected}${journalLine}\n\nThis file is the outline and contents only. Read the journal for file paths, decisions, commands and validation.${nudge}`
          : `${MEMORY_RULES}\n\nNo session memory has been saved yet.${journalLine}${nudge}`;
        event.system.push({ type: "text", text });
      });
      if (contextRegistration?.dispose) registrations.push(contextRegistration);

      const compactionRegistration = await ctx.session.hook("compaction", async (event) => {
        // Keep the native compaction path responsive: wait briefly for the
        // fallback summary, then let it finish in the background.
        const task = refreshFromCompaction(ctx, event).catch(() => {});
        let timer;
        await Promise.race([
          task,
          new Promise((resolve) => {
            timer = setTimeout(resolve, 15000);
            timer.unref?.();
          }),
        ]);
        if (timer) clearTimeout(timer);
      });
      if (compactionRegistration?.dispose) registrations.push(compactionRegistration);
    }

    if (ctx?.tool?.transform) {
      const toolRegistration = await ctx.tool.transform((editor) => {
        editor.add({
          name: "zhqyu_memory_read",
          description: "Read the current session's saved memory. Use it when the memory index is not enough and you need exact prior goals, decisions, file paths, constraints, open questions, next steps, or validation details. Returns only this session's memory.",
          input: READ_INPUT,
          execute: async (input, toolContext) => {
            const sessionID = toolContext?.sessionID;
            if (!sessionID) return { content: "No session memory is available: no session ID was provided." };
            const memory = await loadMemory(sessionID).catch(() => "");
            const limit = Math.max(1, Math.min(500, Number(input?.limit) || READ_DEFAULT_LIMIT));

            if (input?.date) {
              const files = await resolveJournalDay(sessionID, input.date);
              if (!files.length) {
                const available = await listJournalFiles(sessionID);
                return {
                  content: `No journal entries for ${JSON.stringify(input.date)}. Available: ${available.join(", ") || "none"}.`,
                };
              }
              const parts = [];
              for (const name of files) {
                const content = await readFile(join(journalDir(sessionID), name), "utf8").catch(() => "");
                if (content) parts.push(content.trimEnd());
              }
              const text = parts.join("\n\n") || "Journal day is empty.";
              if (text.length <= READ_MAX_OUTPUT) return { content: text };
              return {
                content: `${text.slice(0, READ_MAX_OUTPUT)}\n\n[truncated: ${text.length} chars total. Read one shard by name, e.g. date="${files[0].replace(/\.md$/, "")}-2".]`,
              };
            }

            if (input?.query) {
              return { content: await searchMemory(sessionID, memory, input.query, limit) };
            }

            if (input?.section) {
              const sections = parseSections(memory);
              const wanted = String(input.section).trim().toLowerCase();
              const match = Object.keys(sections).find((name) => name.toLowerCase() === wanted);
              if (!match) {
                return {
                  content: `Section not found. Available sections: ${Object.keys(sections).join(", ") || "none"}.`,
                };
              }
              return { content: `## ${match}\n${sections[match]}`.slice(0, MAX_MEMORY) };
            }

            const files = await listJournalFiles(sessionID);
            if (!memory && !files.length) return { content: "No session memory has been saved for this session yet." };
            const catalog = files.length
              ? `\n\nJournal files:\n${files.slice(-20).reverse().map((name) => `- ${name}`).join("\n")}`
              : "";
            return { content: `${memory || "(no state summary yet)"}${catalog}`.slice(0, READ_MAX_OUTPUT) };
          },
        });

        editor.add({
          name: "zhqyu_memory_update",
          description:
            "Save a concise structured summary of meaningful durable changes in the current session. Pass only the sections that changed: omitted sections keep their stored value, so a focused update never erases unrelated context. Pass an empty string to clear a section on purpose. Call only when the session state materially changed; never save raw conversation or ordinary chatter.",
          input: TOOL_INPUT,
          execute: async (input, toolContext) => {
            const sessionID = toolContext?.sessionID;
            if (!sessionID) return { content: "Memory was not saved: no session ID was provided." };
            let saved = "";
            let journalNote = "";
            // State and journal are written under one lock so a concurrent
            // refresh cannot split the pair or overwrite half of it.
            await withSessionLock(sessionID, async () => {
              // Merge onto the stored state inside the lock: reading outside it
              // would reintroduce the lost-update race the lock exists to stop.
              const existing = await loadMemory(sessionID).catch(() => "");
              const merged = mergeFields(existing, input || {});
              if (merged.legacyArchive) {
                await appendJournalUnlocked(sessionID, `## 迁移前的状态摘要\n${merged.legacyArchive}`).catch(() => {});
              }
              if (input?.journal) {
                try {
                  const target = await appendJournalUnlocked(sessionID, input.journal);
                  if (target) journalNote = ` Journal entry appended to ${target.split("/").pop()}.`;
                } catch (error) {
                  await debugLog("journal-failed", error?.message || error);
                }
              }
              // Build the TOC after the journal write so today's entry shows up.
              const toc = await buildJournalIndex(sessionID).catch(() => "");
              saved = await persistMemoryUnlocked(ctx, sessionID, renderMemory(merged, toc));
            });
            if (input?.journal) void mergeOldJournal(sessionID).catch(() => {});
            const changed = FIELD_KEYS.filter((key) => typeof input?.[key] === "string");
            await debugLog("updated", `${sessionID} ${saved.length} chars fields=${changed.join(",") || "-"}`);
            const note =
              saved.length > SOFT_LIMIT * 0.9
                ? ` ${usageNote(saved)} Memory is near the limit; consolidate instead of appending more detail.`
                : "";
            return { content: `Saved session memory for ${sessionID}.${journalNote}${note}` };
          },
        });
      });
      if (toolRegistration?.dispose) registrations.push(toolRegistration);
    }

    let subscriptionTask = null;
    if (ctx?.event?.subscribe) {
      subscriptionTask = (async () => {
        let stream;
        try {
          stream = ctx.event.subscribe({ signal: controller.signal });
        } catch (error) {
          await debugLog("subscribe-call-failed", error?.message || error);
          return;
        }
        // Record the real shape once: a wrong assumption here silently disables
        // every event-driven path (turn fallback, session.deleted cleanup).
        const shape =
          stream && typeof stream[Symbol.asyncIterator] === "function"
            ? "async-iterable"
            : stream && typeof stream.then === "function"
              ? "promise"
              : stream && typeof stream.on === "function"
                ? "emitter"
                : stream && typeof stream[Symbol.iterator] === "function"
                  ? "sync-iterable"
                  : typeof stream;
        await debugLog(
          "subscribe-start",
          `shape=${shape} keys=${stream && typeof stream === "object" ? Object.keys(stream).join(",") : "-"}`,
        );
        const seen = new Set();
        try {
          for await (const event of stream) {
            if (disposed) return;
            try {
              const eventSessionID =
                event?.properties?.sessionID || event?.sessionID || event?.data?.sessionID;
              // Log the first occurrence of each event type so a naming change
              // is visible instead of silently matching nothing.
              if (event?.type && !seen.has(event.type)) {
                seen.add(event.type);
                if (seen.size <= 25) {
                  await debugLog(
                    "event-seen",
                    `${event.type} session=${eventSessionID ? "yes" : "no"} keys=${Object.keys(event.properties || {}).join(",")}`,
                  );
                }
              }
              if (event?.type === "session.deleted") {
                if (eventSessionID) {
                  // Mark first so a late refresh cannot recreate the directory,
                  // then wait for any in-flight write before removing it.
                  deletedSessions.add(safeId(eventSessionID));
                  turnCounts.delete(eventSessionID);
                  lastMerge.delete(eventSessionID);
                  lastTurnAt.delete(eventSessionID);
                  refreshing.delete(eventSessionID);
                  await withSessionLock(eventSessionID, () =>
                    rm(sessionDir(eventSessionID), { recursive: true, force: true }),
                  ).catch(() => {});
                }
                continue;
              }
              if (event?.type === "session.idle") {
                if (!eventSessionID) {
                  // Surface an event-shape change instead of silently counting
                  // nothing: this is the only signal that turn fallback broke.
                  await debugLog("event-no-session", `session.idle keys=${Object.keys(event || {}).join(",")}`);
                  continue;
                }
                void refreshOnIdle(ctx, eventSessionID);
                continue;
              }
              // Server-side turn signal: session.idle is TUI-only, so a finished
              // step is what actually indicates the session produced output.
              if (
                (event?.type === "session.step.ended" || event?.type === "session.text.ended") &&
                eventSessionID
              ) {
                void noteTurnActivity(ctx, eventSessionID);
              }
            } catch (error) {
              // One bad event must not stop the subscription.
              await debugLog("event-failed", error?.message || error);
            }
          }
        } catch (error) {
          // The stream ended. Record why: a silent end looks identical to a
          // healthy idle subscription.
          await debugLog("subscribe-ended", error?.message || "stream closed");
        }
      })();
    }

    // session.deleted never arrives, so reconcile stored directories against
    // the real session list at startup as well as during use.
    void maybePruneDeleted(ctx);

    return async () => {
      disposed = true;
      controller.abort();
      // Never await the subscription task: an SSE stream that ignores abort
      // would hang dispose and leave the old instance subscribed forever, which
      // is exactly how four stale instances kept processing events.
      // Shared counters are deliberately NOT cleared here: a hot reload keeps
      // them so the next instance resumes counting instead of restarting at 1.
      for (const registration of registrations) {
        try {
          await registration.dispose?.();
        } catch {
          // Cleanup is best-effort.
        }
      }
    };
  },
};
