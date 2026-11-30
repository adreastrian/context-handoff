import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { discoverSessions, resolveRef } from "../src/discover.ts";

const ENV_KEYS = ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_SESSION_DIR"] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

const home = () => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "context-handoff-"));

const writeJsonl = (filePath: string, records: ReadonlyArray<unknown>) => {
  NodeFS.mkdirSync(NodePath.dirname(filePath), { recursive: true });
  NodeFS.writeFileSync(filePath, records.map((record) => JSON.stringify(record)).join("\n") + "\n");
};

const claudeTurn = (sessionId: string, cwd: string, input: Record<string, unknown> = {}) => [
  { type: "user", uuid: `${sessionId}-u`, sessionId, cwd, message: { role: "user", content: "Fix the bug" } },
  {
    type: "assistant",
    uuid: `${sessionId}-a`,
    sessionId,
    cwd,
    message: {
      role: "assistant",
      model: "claude-test",
      content: [{ type: "text", text: "Fixed" }, { type: "tool_use", id: "t", name: "delegate", input }],
    },
  },
];

const codexRollout = (threadId: string, cwd: string, text: string) => [
  { type: "session_meta", payload: { id: threadId, cwd, source: "cli" } },
  { type: "event_msg", payload: { type: "user_message", message: text } },
];

describe("discoverSessions", () => {
  it.effect("ignores a cwd that only appears inside a tool input", () =>
    Effect.gen(function* () {
      const dir = home();
      process.env.CLAUDE_CONFIG_DIR = dir;
      writeJsonl(NodePath.join(dir, "projects", "a", "session-a.jsonl"), claudeTurn("session-a", "/work/a", { cwd: "/work/b" }));
      writeJsonl(NodePath.join(dir, "projects", "b", "session-b.jsonl"), claudeTurn("session-b", "/work/b"));
      const found = yield* discoverSessions({ cwd: "/work/b", from: "claude" });
      assert.deepEqual(found.sessions.map((session) => session.file.ref), ["claude:session-b"]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("takes the rewound rollout of a Codex thread even when the original was rewritten later", () =>
    Effect.gen(function* () {
      const dir = home();
      process.env.CODEX_HOME = dir;
      const day = NodePath.join(dir, "sessions", "2026", "01", "01");
      const original = NodePath.join(day, "rollout-2026-01-01T10-00-00-11111111-1111-4111-8111-111111111111.jsonl");
      const rewound = NodePath.join(day, "rollout-2026-01-01T11-00-00-11111111-1111-4111-8111-111111111111_22222222-2222-4222-8222-222222222222.jsonl");
      writeJsonl(rewound, codexRollout("11111111-1111-4111-8111-111111111111", "/work", "Rewound request"));
      writeJsonl(original, codexRollout("11111111-1111-4111-8111-111111111111", "/work", "Original request"));
      const later = new Date(Date.now() + 60_000);
      NodeFS.utimesSync(original, later, later);
      const found = yield* discoverSessions({ cwd: "/work", from: "codex" });
      assert.deepEqual(found.sessions.map((session) => session.file.filePath), [rewound]);
      assert.strictEqual((yield* resolveRef("codex:11111111-1111-4111-8111-111111111111")).filePath, rewound);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("resolveRef", () => {
  it.effect("finds a renamed Pi session by the ID in its header", () =>
    Effect.gen(function* () {
      const dir = home();
      process.env.PI_CODING_AGENT_SESSION_DIR = dir;
      const filePath = NodePath.join(dir, "renamed.jsonl");
      writeJsonl(filePath, [{ type: "session", id: "pi-session-1", cwd: "/work" }]);
      assert.strictEqual((yield* resolveRef("pi:pi-session-1")).filePath, filePath);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
