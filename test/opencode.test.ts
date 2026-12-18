import { assert, it } from "@effect/vitest";

import { parseRef } from "../src/discover.ts";
import { targetArgv } from "../src/launch.ts";

it("resolves an OpenCode session ID without losing its case", () => {
  assert.deepEqual(parseRef("opencode:ses_Ab123"), { source: "opencode", sessionId: "ses_Ab123" });
});

it("passes the handoff as OpenCode's initial prompt", () => {
  assert.deepEqual(targetArgv("opencode", "history", "resume"), [
    "opencode", "--prompt", "history\n\nUser message:\nresume",
  ]);
});
