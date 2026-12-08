import assert from "node:assert/strict";
import { access, mkdir, readdir, writeFile } from "node:fs/promises";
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
    assert.ok(await exists(dotDir), "dot directory was inspected");

    const names = await readdir(h.sessionsDir);
    assert.equal(names.includes(Buffer.from("ses_dead").toString("hex")), false, "dead directory still listed");
  } finally {
    await h.close();
  }
});
