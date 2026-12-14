import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The plugin reads HOME / XDG_CONFIG_HOME at module load time, so every test
// gets its own temporary data directory and a fresh module instance.
export async function createHarness({ env = {}, generate, get, context } = {}) {
  const home = await mkdtemp(join(tmpdir(), "zhqyu-test-"));
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = join(home, ".config");
  // Turn fallback off by default: tests drive events explicitly.
  process.env.ZHQYU_MEMORY_TURNS = "0";
  for (const [key, value] of Object.entries(env)) process.env[key] = String(value);

  const calls = { generate: 0 };
  const queue = [];
  const tools = {};
  const ctx = {
    session: {
      hook: async () => ({ dispose() {} }),
      context:
        context ||
        (async () => [
          { info: { role: "user" }, parts: [{ type: "text", text: "do the work" }, { type: "tool", name: "edit" }] },
        ]),
      get:
        get ||
        (async ({ sessionID }) => {
          return { id: sessionID };
        }),
    },
    generate: {
      text: async () => {
        calls.generate += 1;
        const value = typeof generate === "function" ? generate(calls.generate) : generate;
        return { text: value ?? "NO_MEMORY" };
      },
    },
    model: {
      default: async () => ({ location: {}, data: { id: "mock", modelID: "mock", providerID: "mock" } }),
    },
    tool: {
      transform: async (callback) => {
        callback({ add: (definition) => (tools[definition.name] = definition) });
        return { dispose() {} };
      },
    },
    event: {
      subscribe: async function* ({ signal }) {
        while (!signal.aborted) {
          if (queue.length) {
            yield queue.shift();
            continue;
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      },
    },
  };

  const module = await import(`${new URL("../index.js", import.meta.url).href}?t=${Date.now()}`);
  const cleanup = await module.default.setup(ctx);

  const sessionsDir = join(home, ".config/opencode/zhqyu-session-memory/sessions");
  return {
    home,
    ctx,
    tools,
    calls,
    sessionsDir,
    sessionDir: (sessionID) => join(sessionsDir, Buffer.from(sessionID).toString("hex")),
    readMemory: (sessionID) => readFile(join(sessionsDir, Buffer.from(sessionID).toString("hex"), "MEMORY.md"), "utf8"),
    push: (event) => queue.push(event),
    close: async () => {
      await cleanup?.();
      await rm(home, { recursive: true, force: true });
    },
  };
}

export function dateStamp(date = new Date()) {
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
