import { assert, describe, it } from "@effect/vitest";

import { ProviderInstanceId, parseAgentSessionTranscript } from "../src/upstream/sessionScanner.ts";

const parse = (source: "claudeAgent" | "codex" | "pi", records: ReadonlyArray<unknown>) =>
  parseAgentSessionTranscript({
    source,
    providerInstanceId: ProviderInstanceId.make(source),
    fallbackSessionId: "fallback",
    lastActiveAtMs: 0,
    contents: records.map((record) => JSON.stringify(record)).join("\n"),
  });

const itemIds = (thread: ReturnType<typeof parse>) => thread?.messages.map((message) => message.itemId);

describe("message item IDs", () => {
  it("names each Claude Code message by its record uuid", () => {
    const thread = parse("claudeAgent", [
      { type: "user", uuid: "u-1", sessionId: "s", message: { role: "user", content: "Fix the bug" } },
      {
        type: "assistant",
        uuid: "a-1",
        sessionId: "s",
        message: { role: "assistant", model: "claude-test", content: [{ type: "text", text: "Fixed" }] },
      },
    ]);
    assert.deepEqual(itemIds(thread), ["u-1", "a-1"]);
  });

  it("names each Pi message by its entry id", () => {
    const thread = parse("pi", [
      { type: "session", id: "pi-session", cwd: "/work" },
      { type: "message", id: "e-1", parentId: null, message: { role: "user", content: "Fix the bug" } },
      { type: "message", id: "e-2", parentId: "e-1", message: { role: "assistant", content: "Fixed" } },
    ]);
    assert.deepEqual(itemIds(thread), ["e-1", "e-2"]);
  });

  it("names a Codex message by its payload id, else by its line", () => {
    const thread = parse("codex", [
      { type: "session_meta", payload: { id: "thread-1", cwd: "/work" } },
      { type: "event_msg", payload: { type: "user_message", message: "Fix the bug" } },
      {
        type: "response_item",
        payload: { type: "message", role: "assistant", id: "msg_1", content: [{ type: "output_text", text: "Fixed" }] },
      },
    ]);
    assert.deepEqual(itemIds(thread), ["line:1", "msg_1"]);
  });
});
