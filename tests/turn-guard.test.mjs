import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { createHarness, wait } from "./helpers.mjs";

test("a second process skips a refresh that just happened", async () => {
  const h = await createHarness({
    env: {
      ZHQYU_MEMORY_TURNS: 1,
      ZHQYU_MEMORY_TURN_WINDOW_MS: 0,
      ZHQYU_MEMORY_REFRESH_GUARD_MS: 1200,
      ZHQYU_MEMORY_PRUNE_INTERVAL_MS: 0,
    },
    generate: () => JSON.stringify({ outline: "guard 测试", journal: "## 测试\n- x" }),
  });

  try {
    const step = () => h.push({ type: "session.step.ended", properties: { sessionID: "ses_guard" } });

    step();
    await wait(900);
    assert.equal(h.calls.generate, 1, "first finished turn should refresh once");

    // Within the guard window another process (here: another turn) must skip.
    step();
    await wait(900);
    assert.equal(h.calls.generate, 1, "guard did not suppress the second refresh");

    const log = await readFile(join(h.home, ".config/opencode/zhqyu-session-memory/logs/compaction.log"), "utf8");
    assert.match(log, /turn-skip/);

    // Once the marker is stale, refreshes resume.
    await wait(800);
    step();
    await wait(900);
    assert.equal(h.calls.generate, 2, "guard never expired");
  } finally {
    await h.close();
  }
});
