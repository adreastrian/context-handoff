#!/usr/bin/env node
import * as NodePath from "node:path";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as References from "effect/References";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Argument, Command, Flag } from "effect/cli";

import {
  SOURCES,
  discoverSessions,
  loadSession,
  ownSessionId,
  resolveRef,
  userError,
  type LoadedSession,
  type Source,
} from "./discover.ts";
import { buildHandoff } from "./handoff.ts";
import { TARGETS, defaultPrompt, launch, targetArgv } from "./launch.ts";
import { readItem } from "./read.ts";

const VERSION = "0.1.0";

const fromFlag = Flag.Literals("from", SOURCES).pipe(
  Flag.withDescription("Only sessions from this CLI."),
  Flag.optional,
);
const cwdFlag = Flag.String("cwd").pipe(
  Flag.withDescription("The directory whose sessions to list. Defaults to the current directory."),
  Flag.optional,
);
const allFlag = Flag.Boolean("all").pipe(
  Flag.withDescription("Include headless Codex exec runs and Pi child sessions."),
  Flag.withDefault(false),
);
const jsonFlag = Flag.Boolean("json").pipe(Flag.withDescription("Print JSON."), Flag.withDefault(false));
const sessionFlag = Flag.String("session").pipe(
  Flag.withDescription("A session reference, such as codex:<threadId>. Defaults to the newest session for the current directory."),
  Flag.optional,
);
const tokensFlag = Flag.Int("tokens").pipe(
  Flag.withDescription("Shrink the history budget below the default 16000 tokens."),
  Flag.optional,
);

const resolveCwd = (cwd: Option.Option<string>) => NodePath.resolve(Option.getOrElse(cwd, () => process.cwd()));

const visible = (session: LoadedSession, all: boolean) => all || session.file.hidden === null;

const messageCount = (session: LoadedSession) =>
  session.thread.messages.length + session.thread.omittedMessageCount;

const relativeTime = (ms: number) => {
  const minutes = Math.round((Date.now() - ms) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} ${hours === 1 ? "hour" : "hours"} ago`;
  const days = Math.round(hours / 24);
  return days === 1 ? "yesterday" : `${days} days ago`;
};

const SOURCE_COLORS: Record<Source, string> = { claude: "38;5;173", codex: "38;5;117", pi: "38;5;183", opencode: "38;5;114" };

const truncate = (text: string, width: number) => (text.length <= width ? text : `${text.slice(0, width - 1)}…`);

// Terminal-only layout; piped output keeps the stable one-line format that scripts parse.
const terminalRows = (
  sessions: ReadonlyArray<{ ref: string; source: Source; title: string; mtimeMs: number; messages: number; hidden: string | null }>,
  width: number,
  color: boolean,
) => {
  const paint = (code: string, text: string) => (color ? `\x1b[${code}m${text}\x1b[0m` : text);
  const cells = sessions.map((session) => ({
    session,
    when: relativeTime(session.mtimeMs),
    count: `${session.messages} msgs${session.hidden === null ? "" : ` [${session.hidden}]`}`,
  }));
  const refWidth = Math.max(...cells.map((cell) => cell.session.ref.length));
  const whenWidth = Math.max(...cells.map((cell) => cell.when.length));
  const countWidth = Math.max(...cells.map((cell) => cell.count.length));
  const titleWidth = Math.max(12, width - refWidth - whenWidth - countWidth - 6);
  return cells.map(({ session, when, count }) => {
    const id = session.ref.slice(session.source.length);
    return [
      paint(SOURCE_COLORS[session.source], session.source) + paint("2", id.padEnd(refWidth - session.source.length)),
      paint("36", when.padEnd(whenWidth)),
      paint("2", count.padEnd(countWidth)),
      truncate(session.title, titleWidth),
    ].join("  ");
  });
};

const listCommand = Command.make(
  "list",
  { from: fromFlag, cwd: cwdFlag, all: allFlag, json: jsonFlag },
  Effect.fn("cli.list")(function* (input) {
    const cwd = resolveCwd(input.cwd);
    const found = yield* discoverSessions({ cwd, from: Option.getOrUndefined(input.from) });
    const shown = found.sessions.filter((session) => visible(session, input.all));
    const sessions = shown.map((session) => ({
      ref: session.file.ref,
      source: session.file.source,
      title: session.title,
      updatedAt: new Date(session.file.mtimeMs).toISOString(),
      messages: messageCount(session),
      hidden: session.file.hidden,
      file: session.file.filePath,
    }));
    if (input.json) {
      return yield* Console.log(JSON.stringify({ cwd, sessions, skipped: found.skipped }, null, 2));
    }
    if (sessions.length === 0) yield* Console.log(`No sessions recorded for ${cwd}.`);
    if (process.stdout.isTTY && sessions.length > 0) {
      const rows = terminalRows(
        shown.map((session) => ({
          ref: session.file.ref,
          source: session.file.source,
          title: session.title,
          mtimeMs: session.file.mtimeMs,
          messages: messageCount(session),
          hidden: session.file.hidden,
        })),
        process.stdout.columns ?? 100,
        process.env.NO_COLOR === undefined,
      );
      for (const row of rows) yield* Console.log(row);
    }
    for (const session of process.stdout.isTTY ? [] : sessions) {
      const hidden = session.hidden === null ? "" : ` [${session.hidden}]`;
      yield* Console.log(`${session.ref}  ${session.updatedAt}  ${session.messages} messages${hidden}  ${session.title}`);
    }
    for (const skipped of found.skipped) {
      yield* Console.log(`Skipped ${skipped.ref}: ${skipped.reason} (${skipped.filePath})`);
    }
  }),
).pipe(Command.withDescription("List the sessions recorded for a directory, newest first."));

const pickSession = Effect.fn("cli.pickSession")(function* (input: {
  readonly from: Option.Option<Source>;
  readonly session: Option.Option<string>;
}) {
  if (Option.isSome(input.session)) {
    const result = yield* loadSession(yield* resolveRef(input.session.value));
    if (result.kind === "loaded") return result.session;
    return yield* Effect.fail(
      userError(
        result.kind === "empty"
          ? `${result.file.ref} has no messages to hand off.`
          : `Could not read ${result.file.ref}: ${result.reason}.`,
      ),
    );
  }
  const cwd = process.cwd();
  const from = Option.getOrUndefined(input.from);
  const found = yield* discoverSessions({ cwd, from, newestOnly: true });
  const newest = found.sessions.find((session) => visible(session, false));
  if (newest !== undefined) return newest;
  if (from === "opencode" && found.skipped[0]) {
    return yield* Effect.fail(userError(`Could not read ${found.skipped[0].ref}: ${found.skipped[0].reason}.`));
  }
  const ownSkipped = (from === undefined ? SOURCES : [from]).some((source) => ownSessionId(source) !== undefined);
  return yield* Effect.fail(
    userError(
      `No ${from === undefined ? "" : `${from} `}sessions recorded for ${cwd}${ownSkipped ? " besides this agent's own" : ""}. Run \`context-handoff list --all\` to see every session.`,
    ),
  );
});

const buildFlags = { from: fromFlag, session: sessionFlag, tokens: tokensFlag };

const buildCommand = Command.make(
  "build",
  { ...buildFlags, json: jsonFlag },
  Effect.fn("cli.build")(function* (input) {
    const handoff = buildHandoff(yield* pickSession(input), Option.getOrUndefined(input.tokens));
    yield* Console.log(input.json ? JSON.stringify(handoff, null, 2) : handoff.text);
  }),
).pipe(Command.withDescription("Print the handoff text for a session."));

const toCommand = Command.make(
  "to",
  {
    target: Argument.Literals("target", TARGETS).pipe(Argument.withDescription("The CLI to start.")),
    ...buildFlags,
    prompt: Flag.String("prompt").pipe(
      Flag.withDescription("The request that follows the handoff. Defaults to a request to check the working tree and wait."),
      Flag.optional,
    ),
    dryRun: Flag.Boolean("dry-run").pipe(
      Flag.withDescription("Print the command line as JSON instead of starting the CLI."),
      Flag.withDefault(false),
    ),
  },
  Effect.fn("cli.to")(function* (input) {
    const session = yield* pickSession(input);
    const handoff = buildHandoff(session, Option.getOrUndefined(input.tokens));
    const prompt = Option.getOrElse(
      Option.filter(input.prompt, (text) => text.trim() !== ""),
      () => defaultPrompt(session.cwd ?? process.cwd()),
    );
    const argv = yield* Effect.try({
      try: () => targetArgv(input.target, handoff.text, prompt),
      catch: (cause) => (cause instanceof Error ? userError(cause.message) : userError(String(cause))),
    });
    if (input.dryRun) return yield* Console.log(JSON.stringify(argv));
    const status = yield* Effect.try({
      try: () => launch(argv),
      catch: (cause) => (cause instanceof Error ? userError(cause.message) : userError(String(cause))),
    });
    process.exitCode = status;
  }),
).pipe(Command.withDescription("Start claude, codex, pi, or opencode with the handoff as its first message."));

const readCommand = Command.make(
  "read",
  {
    ref: Argument.String("ref").pipe(Argument.withDescription("A session reference, such as claude:<sessionId>.")),
    itemId: Argument.String("item-id").pipe(Argument.withDescription("An item ID from the handoff.")),
    offset: Flag.Int("offset").pipe(Flag.withDescription("The character to start at."), Flag.withDefault(0)),
    maxChars: Flag.Int("max-chars").pipe(Flag.withDescription("The most characters to print."), Flag.withDefault(4000)),
    json: jsonFlag,
  },
  Effect.fn("cli.read")(function* (input) {
    const item = yield* readItem(input);
    if (input.json) return yield* Console.log(JSON.stringify(item, null, 2));
    yield* Console.log(`[${item.ref} item=${item.itemId} role=${item.role} chars ${item.offset}-${item.offset + item.text.length} of ${item.totalChars}]`);
    yield* Console.log(item.text);
    if (item.nextOffset !== null) yield* Console.log(`[nextOffset: ${item.nextOffset}]`);
  }),
).pipe(Command.withDescription("Print one item from a session, or a slice of it."));

const cli = Command.make("context-handoff").pipe(
  Command.withDescription("Move a conversation between the Claude Code, Codex, Pi, and OpenCode agents."),
  Command.withSubcommands([listCommand, buildCommand, toCommand, readCommand]),
);

// Upstream logs unreadable transcripts; `list` already reports them as skipped, so logs would only add noise to stdout.
Command.run(cli, { version: VERSION }).pipe(
  Effect.scoped,
  Effect.provideService(References.MinimumLogLevel, "None"),
  Effect.provide(NodeServices.layer),
  NodeRuntime.runMain,
);
