import assert from "node:assert/strict";
import { access, mkdir, readdir, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { createHarness, wait } from "./helpers.mjs";

async function seed(h, sessionID) {
  const dir = h.sessionDir(sessionID);
  await mkdir(join(dir, "journal"), { recursive: true });
  await writeFile(join(dir, "MEMORY.md"), "# Session Memory\n\n## 大纲\n测试\n\n## 目录\n- （暂无日志）\n");
  await writeFile(join(dir, "journal", "2026-11-23.md"), "# 2026-11-23 工作日志\n\n## 10:00 工作\n- x\n");
  return dir;
}

const exists = async (path) => {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
};

test("prune removes confirmed deletions and keeps everything else", async () => {
  const h = await createHarness({
    env: {
      ZHQYU_MEMORY_TURNS: 1,
      ZHQYU_MEMORY_TURN_WINDOW_MS: 0,
      ZHQYU_MEMORY_PRUNE_INTERVAL_MS: 50,
    },
    generate: "NO_MEMORY",
    get: async ({ sessionID }) => {
      if (sessionID === "ses_live") return { id: sessionID };
      if (sessionID === "ses_dead") {
        const error = new Error("Session.NotFoundError");
        error.name = "Session.NotFoundError";
        throw error;
      }
      const error = new Error("Expected object");
      error.name = "SchemaError";
      throw error;
    },
  });

  try {
    const live = await seed(h, "ses_live");
    const dead = await seed(h, "ses_dead");
    const broken = await seed(h, "ses_broken");
    const weird = join(h.sessionsDir, "not-a-hex-dir");
    await mkdir(weird, { recursive: true });
    // Hex-encoded but decodes to a non-ses_ id: a leftover test directory. It
    // must be left alone instead of queried on every pass.
    const fakeHex = join(h.sessionsDir, Buffer.from("mock-v2-1234").toString("hex"));
    await mkdir(fakeHex, { recursive: true });
    const dotDir = join(h.sessionsDir, ".stale");
    await mkdir(dotDir, { recursive: true });

    // Setup already ran one pass before these directories existed; wait past the
    // throttle and let one finished turn trigger the next pass.
    await wait(120);
    h.push({ type: "session.step.ended", properties: { sessionID: "ses_live" } });
    await wait(700);

    assert.ok(await exists(live), "live session memory was deleted");
    assert.equal(await exists(dead), false, "deleted session memory was kept");
    assert.ok(await exists(broken), "a lookup error must not delete memory");
    assert.ok(await exists(weird), "non-hex directory was inspected");
    assert.ok(await exists(fakeHex), "non-session hex directory was inspected");
    assert.ok(await exists(dotDir), "dot directory was inspected");

    const names = await readdir(h.sessionsDir);
    assert.equal(names.includes(Buffer.from("ses_dead").toString("hex")), false, "dead directory still listed");
  } finally {
    await h.close();
  }
});

test("prune reclaims marker-only shells once the guard window has passed", async () => {
  const h = await createHarness({
    env: {
      ZHQYU_MEMORY_TURNS: 1,
      ZHQYU_MEMORY_TURN_WINDOW_MS: 0,
      ZHQYU_MEMORY_PRUNE_INTERVAL_MS: 50,
      ZHQYU_MEMORY_REFRESH_GUARD_MS: 60000,
    },
    generate: "NO_MEMORY",
    get: async ({ sessionID }) => ({ id: sessionID }),
  });

  try {
    const stale = join(h.sessionsDir, Buffer.from("ses_stale").toString("hex"));
    const fresh = join(h.sessionsDir, Buffer.from("ses_fresh").toString("hex"));
    await mkdir(stale, { recursive: true });
    await mkdir(fresh, { recursive: true });
    await writeFile(join(stale, ".last-refresh"), "1 1");
    await writeFile(join(fresh, ".last-refresh"), "1 1");

    // Age the shell past the guard window; the fresh one stays inside it.
    const old = new Date(Date.now() - 30 * 60000);
    await utimes(join(stale, ".last-refresh"), old, old);
    await utimes(stale, old, old);

    await wait(120);
    // Trigger the pass from another session: a refresh of ses_stale would write
    // its own guard marker and reset the mtime this test aged on purpose.
    h.push({ type: "session.step.ended", properties: { sessionID: "ses_trigger" } });
    await wait(700);

    assert.equal(await exists(stale), false, "expired marker-only shell was kept");
    assert.ok(await exists(fresh), "a shell inside the guard window was deleted");
  } finally {
    await h.close();
  }
});
