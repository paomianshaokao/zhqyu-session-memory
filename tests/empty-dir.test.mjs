import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import { test } from "node:test";
import { createHarness, wait } from "./helpers.mjs";

const exists = async (path) => {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
};

test("a refresh that writes nothing leaves no empty directory", async () => {
  const h = await createHarness({
    env: {
      ZHQYU_MEMORY_TURNS: 1,
      ZHQYU_MEMORY_TURN_WINDOW_MS: 0,
      ZHQYU_MEMORY_REFRESH_GUARD_MS: 0,
      ZHQYU_MEMORY_PRUNE_INTERVAL_MS: 0,
    },
    generate: "NO_MEMORY",
    // No transcript: the refresh must bail out without writing anything.
    context: async () => [],
  });

  try {
    h.push({ type: "session.step.ended", properties: { sessionID: "ses_empty" } });
    await wait(700);

    assert.equal(await exists(h.sessionDir("ses_empty")), false, "empty directory was left behind");
  } finally {
    await h.close();
  }
});
