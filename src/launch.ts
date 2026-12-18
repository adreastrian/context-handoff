import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { userError } from "./discover.ts";

export const TARGETS = ["claude", "codex", "pi", "opencode"] as const;
export type Target = (typeof TARGETS)[number];

// Linux's MAX_ARG_STRLEN: one argument, counting its terminating NUL.
const MAX_ARGUMENT_BYTES = 128 * 1024;

// From t3code apps/server/src/orchestration-v2/ContextHandoffDelivery.ts, so the target reads the handoff the way T3 Code delivers it inline.
export const withInlineContext = (context: string, userText: string): string =>
  context === "" ? userText : `${context}\n\nUser message:\n${userText}`;

export const defaultPrompt = (cwd: string) =>
  [
    "Read the context above as background, not as a request.",
    `Run \`git status\` and \`git diff\` in ${cwd}.`,
    "Then say in a few lines what you understood, and wait for my instructions.",
  ].join(" ");

export function targetArgv(target: Target, context: string, prompt: string): Array<string> {
  const message = withInlineContext(context, prompt);
  const bytes = Buffer.byteLength(message) + 1;
  if (bytes > MAX_ARGUMENT_BYTES) {
    throw userError(
      `The handoff and prompt take ${bytes} bytes, over the ${MAX_ARGUMENT_BYTES}-byte limit on one argument. Shorten --prompt or lower --tokens.`,
    );
  }
  // -- stops Pi's option parsing, but Pi still reads an argument that starts with @ as a file. The handoff header comes first, so the message never does.
  if (target === "opencode") return [target, "--prompt", message];
  return target === "pi" ? [target, "--", message] : [target, message];
}

function findExecutable(name: string): string | undefined {
  for (const directory of (process.env.PATH ?? "").split(NodePath.delimiter)) {
    if (directory === "") continue;
    const candidate = NodePath.join(directory, name);
    try {
      NodeFS.accessSync(candidate, NodeFS.constants.X_OK);
      if (NodeFS.statSync(candidate).isFile()) return candidate;
    } catch {
      continue;
    }
  }
  return undefined;
}

export function launch(argv: ReadonlyArray<string>): number {
  const [name, ...args] = argv;
  const executable = name === undefined ? undefined : findExecutable(name);
  if (name === undefined || executable === undefined) {
    throw userError(`${name ?? "The target CLI"} is not on PATH.`);
  }
  if (process.execve !== undefined) process.execve(executable, [name, ...args], process.env);
  const result = NodeChildProcess.spawnSync(executable, args, { stdio: "inherit" });
  return result.status ?? 1;
}
