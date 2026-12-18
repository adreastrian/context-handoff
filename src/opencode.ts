import { execFile } from "node:child_process";
import { promisify } from "node:util";

import * as Effect from "effect/Effect";

import type { LoadedSession, LoadResult, SessionFile } from "./discover.ts";

const exec = promisify(execFile);
const maxBytes = 32 * 1024 * 1024;
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const run = (args: string[], cwd: string) =>
  Effect.tryPromise({
    try: async (signal) => {
      const { stdout } = await exec("opencode", ["session", ...args, "--standalone"], {
        cwd, signal, timeout: 30_000, maxBuffer: maxBytes, encoding: "utf8",
      });
      return JSON.parse(stdout) as unknown;
    },
    // A process error can contain the raw export, including private tool output.
    catch: (error) => {
      const code = isObject(error) ? error.code : undefined;
      if (code === "ENOENT") return "OpenCode or its working directory was not found";
      if (code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return "OpenCode export exceeds 32 MiB";
      return `OpenCode session ${args[0]} failed. Check that OpenCode 2 is installed and the session is available`;
    },
  });

export function openCodeFile(sessionId: string, mtimeMs = 0): SessionFile {
  const ref = `opencode:${sessionId}`;
  return { source: "opencode", sessionId, ref, filePath: ref, mtimeMs, hidden: null };
}

const validId = (id: unknown): id is string => typeof id === "string" && /^ses_[a-zA-Z0-9_-]+$/.test(id);

export const listOpenCode = Effect.fn("opencode.list")(function* (cwd: string) {
  // OpenCode defaults to the newest 100 sessions across the entire project.
  const rows = yield* run(["list", "--format", "json", "--max-count", "2147483647"], cwd);
  if (!Array.isArray(rows)) return yield* Effect.fail("Invalid OpenCode session list");
  return rows.flatMap((row: unknown) =>
    isObject(row) && row.directory === cwd && validId(row.id) && typeof row.updated === "number"
      ? [openCodeFile(row.id, row.updated)]
      : [],
  );
});

type Message = LoadedSession["thread"]["messages"][number];

function visibleMessage(message: unknown): Message[] {
  if (!isObject(message) || typeof message.id !== "string") return [];
  const role = message.type;
  if (role !== "user" && role !== "assistant") return [];
  const text = role === "user" ? message.text : Array.isArray(message.content)
    ? message.content.flatMap((part: unknown) =>
        isObject(part) && part.type === "text" && typeof part.text === "string" ? [part.text] : [],
      ).join("\n")
    : undefined;
  return typeof text === "string" && text.trim() ? [{ itemId: message.id, role, text }] : [];
}

export const exportOpenCode = Effect.fn("opencode.export")(function* (file: SessionFile, cwd = process.cwd()) {
  if (!validId(file.sessionId)) return yield* Effect.fail("Invalid OpenCode session ID");
  const data = yield* run(["export", file.sessionId], cwd);
  if (!isObject(data) || !isObject(data.info) || data.info.id !== file.sessionId ||
      !isObject(data.info.location) || typeof data.info.location.directory !== "string" ||
      !Array.isArray(data.messages)) {
    return yield* Effect.fail("Unrecognized OpenCode export. Use OpenCode 2.");
  }
  return {
    cwd: data.info.location.directory,
    title: typeof data.info.title === "string" ? data.info.title : undefined,
    messages: data.messages.flatMap(visibleMessage),
  };
});

export const loadOpenCode = (file: SessionFile, cwd?: string) =>
  exportOpenCode(file, cwd).pipe(
    Effect.map((data): LoadResult => {
      if (cwd !== undefined && data.cwd !== cwd) return { kind: "skipped", file, reason: "directory changed" };
      const first = data.messages.find((message) => message.role === "user");
      if (!first) return { kind: "empty", file };
      const messages = data.messages.slice(-200);
      if (!messages.includes(first)) messages[0] = first;
      return {
        kind: "loaded",
        session: {
          file,
          cwd: data.cwd,
          title: data.title || first.text.replace(/\s+/g, " ").slice(0, 120),
          thread: { source: "opencode", messages, omittedMessageCount: data.messages.length - messages.length },
        },
      };
    }),
    Effect.catch((reason) => Effect.succeed<LoadResult>({ kind: "skipped", file, reason })),
  );
