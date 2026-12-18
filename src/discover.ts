import * as NodeOS from "node:os";

import * as CliError from "effect/cli/CliError";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import type { HistoryThread } from "./messages.ts";
import { listOpenCode, loadOpenCode, openCodeFile } from "./opencode.ts";
import { expandHomePath, piHome, resolvePiSessionsDir } from "./upstream/paths.ts";
import {
  CODEX_ROLLOUT_ID_PATTERN,
  MAX_IMPORT_BYTES,
  extractCwd,
  ProviderInstanceId,
  parseAgentSessionRecords,
  readCodexHistoryBase,
  readCodexThreadNames,
  readTranscript,
  statOption,
  transcriptChunkReader,
  transcriptIdentity,
  type AgentSessionSource,
} from "./upstream/sessionScanner.ts";

export const SOURCES = ["claude", "codex", "pi", "opencode"] as const;
export type Source = (typeof SOURCES)[number];

export type FileSource = Exclude<Source, "opencode">;

const scannerSource: Record<FileSource, AgentSessionSource> = {
  claude: "claudeAgent",
  codex: "codex",
  pi: "pi",
};

export const toScannerSource = (source: FileSource) => scannerSource[source];

const OWN_SESSION_VARIABLE: Record<Source, string> = {
  claude: "CLAUDE_CODE_SESSION_ID",
  codex: "CODEX_THREAD_ID",
  pi: "PI_SESSION_ID",
  opencode: "OPENCODE_SESSION_ID",
};

export const ownSessionId = (source: Source): string | undefined =>
  process.env[OWN_SESSION_VARIABLE[source]]?.trim() || undefined;

export interface SessionFile {
  readonly source: Source;
  readonly sessionId: string;
  readonly ref: string;
  readonly filePath: string;
  readonly mtimeMs: number;
  readonly hidden: "exec" | "child" | null;
}

export interface LoadedSession {
  readonly file: SessionFile;
  readonly thread: HistoryThread;
  readonly title: string;
  readonly cwd: string | null;
}

export class HandoffError extends Error {}

export const userError = (message: string) =>
  new CliError.UserError({ cause: new HandoffError(message), userMessage: message });

export const makeRef = (source: Source, sessionId: string) => `${source}:${sessionId}`;

export function parseRef(ref: string): { readonly source: Source; readonly sessionId: string } {
  const separator = ref.indexOf(":");
  const source = ref.slice(0, separator);
  const sessionId = ref.slice(separator + 1).trim();
  if (separator === -1 || !SOURCES.includes(source as Source) || sessionId === "") {
    throw new HandoffError(
      `Session reference "${ref}" must look like claude:<id>, codex:<id>, pi:<id>, or opencode:<id>.`,
    );
  }
  return { source: source as Source, sessionId };
}

const home = () => NodeOS.homedir();

const roots = Effect.fn("discover.roots")(function* () {
  const path = yield* Path.Path;
  const env = process.env;
  const claudeDir = env.CLAUDE_CONFIG_DIR?.trim();
  const codexDir = env.CODEX_HOME?.trim();
  const codexHome = codexDir ? path.resolve(expandHomePath(codexDir, home())) : path.join(home(), ".codex");
  return {
    claude: path.join(
      claudeDir ? path.resolve(expandHomePath(claudeDir, home())) : path.join(home(), ".claude"),
      "projects",
    ),
    codexHome,
    codex: path.join(codexHome, "sessions"),
    pi: resolvePiSessionsDir(env, piHome(env, home(), process.platform), path),
  };
});

const listDirectory = (directory: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    return yield* fileSystem
      .readDirectory(directory)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
  });

const CHUNK_BYTES = 1024 * 1024;
// A longer line is skipped. Claude Code repeats the cwd on every record, and Codex and Pi write it in short records.
const LINE_LIMIT = 8 * 1024 * 1024;

const parseObject = (bytes: Buffer): Record<string, unknown> | null => {
  try {
    const value: unknown = JSON.parse(bytes.toString("utf8"));
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};

// Reads the first record and, when given a cwd, whether any record names it in its own cwd field.
const scanFile = Effect.fn("discover.scanFile")(function* (
  filePath: string,
  cwd?: { readonly path: string; readonly source: FileSource },
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const needle = cwd === undefined ? undefined : Buffer.from(JSON.stringify(cwd.path));
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const file = yield* fileSystem.open(filePath, { flag: "r" });
      const readChunk = yield* transcriptChunkReader(file, filePath);
      let first: Record<string, unknown> | null = null;
      let matched = cwd === undefined;
      let lineIndex = 0;
      let parts: Array<Buffer> = [];
      let lineBytes = 0;
      const endLine = () => {
        if (lineBytes <= LINE_LIMIT) {
          const line = parts.length === 1 ? parts[0]! : Buffer.concat(parts);
          const candidate = !matched && cwd !== undefined && needle !== undefined && line.includes(needle);
          if (lineIndex === 0 || candidate) {
            const record = parseObject(line);
            if (lineIndex === 0) first = record;
            if (candidate) {
              const found = extractCwd(record, toScannerSource(cwd.source));
              matched = typeof found === "string" && found.trim() === cwd.path;
            }
          }
        }
        parts = [];
        lineBytes = 0;
        lineIndex += 1;
      };
      const append = (part: Buffer) => {
        lineBytes += part.length;
        if (lineBytes <= LINE_LIMIT && part.length > 0) parts.push(part);
      };
      while (!(matched && lineIndex > 0)) {
        const next = yield* readChunk(CHUNK_BYTES);
        if (Option.isNone(next)) {
          if (lineBytes > 0) endLine();
          break;
        }
        const chunk = Buffer.from(next.value.buffer, next.value.byteOffset, next.value.byteLength);
        let start = 0;
        for (let newline = chunk.indexOf(10); newline !== -1; newline = chunk.indexOf(10, start)) {
          append(chunk.subarray(start, newline));
          endLine();
          start = newline + 1;
          if (matched && lineIndex > 0) break;
        }
        // The reader may reuse its buffer, so a line that runs into the next chunk keeps a copy.
        if (start < chunk.length) append(Buffer.from(chunk.subarray(start)));
      }
      return { matched, first: first as Record<string, unknown> | null };
    }),
  ).pipe(Effect.orElseSucceed(() => ({ matched: false, first: null })));
});

const fieldOf = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined;

function codexSourceKind(first: Record<string, unknown> | null): "subagent" | "exec" | null {
  if (first?.type !== "session_meta") return null;
  const source = fieldOf(first.payload, "source");
  if (typeof source === "object" && source !== null && !Array.isArray(source)) {
    if (Object.hasOwn(source, "subagent") || Object.hasOwn(source, "subAgent")) return "subagent";
  }
  return source === "exec" ? "exec" : null;
}

const mtimeOf = (filePath: string) =>
  statOption(filePath).pipe(
    Effect.map((stats) =>
      Option.match(stats, {
        onNone: () => null,
        onSome: (info) =>
          info.type === "File" ? Option.getOrElse(Option.map(info.mtime, (date) => date.getTime()), () => 0) : null,
      }),
    ),
  );

const claudeFiles = Effect.fn("discover.claudeFiles")(function* () {
  const path = yield* Path.Path;
  const dir = (yield* roots()).claude;
  const files: Array<string> = [];
  for (const project of yield* listDirectory(dir)) {
    for (const name of yield* listDirectory(path.join(dir, project))) {
      if (name.endsWith(".jsonl")) files.push(path.join(dir, project, name));
    }
  }
  return files;
});

const codexFiles = Effect.fn("discover.codexFiles")(function* () {
  const path = yield* Path.Path;
  const dir = (yield* roots()).codex;
  const files: Array<string> = [];
  for (const year of yield* listDirectory(dir)) {
    for (const month of yield* listDirectory(path.join(dir, year))) {
      for (const day of yield* listDirectory(path.join(dir, year, month))) {
        for (const name of yield* listDirectory(path.join(dir, year, month, day))) {
          if (CODEX_ROLLOUT_ID_PATTERN.test(name)) files.push(path.join(dir, year, month, day, name));
        }
      }
    }
  }
  return files;
});

// Pi nests sessions in one directory per cwd, but a custom session directory holds them flat.
const piFiles = Effect.fn("discover.piFiles")(function* () {
  const path = yield* Path.Path;
  const dir = (yield* roots()).pi;
  const files: Array<string> = [];
  for (const entry of yield* listDirectory(dir)) {
    if (entry.endsWith(".jsonl")) {
      files.push(path.join(dir, entry));
      continue;
    }
    for (const name of yield* listDirectory(path.join(dir, entry))) {
      if (name.endsWith(".jsonl")) files.push(path.join(dir, entry, name));
    }
  }
  return files;
});

const filesOf = (source: FileSource) =>
  source === "claude" ? claudeFiles() : source === "codex" ? codexFiles() : piFiles();

const rolloutKey = (filePath: string) => {
  const match = CODEX_ROLLOUT_ID_PATTERN.exec(filePath);
  return match === null ? undefined : { threadId: match[1]!, rolloutId: match[2] ?? match[1]! };
};

const piSessionId = (filePath: string, first: Record<string, unknown> | null) => {
  const id = first?.type === "session" && typeof first.id === "string" ? first.id.trim() : "";
  if (id) return id;
  const name = filePath.slice(filePath.lastIndexOf("/") + 1).replace(/\.jsonl$/, "");
  return name.slice(name.lastIndexOf("_") + 1);
};

const baseName = (filePath: string) =>
  filePath.slice(filePath.lastIndexOf("/") + 1).replace(/\.jsonl(?:\.zst)?$/, "");

const ROLLOUT_TIME_PATTERN = /rollout-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2})/;

// Codex rewrites older rollouts as .jsonl.zst, which resets their mtime, so the time in the name orders a thread's rollouts.
const byNewestRollout = (a: { readonly filePath: string; readonly mtimeMs: number }, b: typeof a) => {
  const aTime = ROLLOUT_TIME_PATTERN.exec(a.filePath)?.[1] ?? "";
  const bTime = ROLLOUT_TIME_PATTERN.exec(b.filePath)?.[1] ?? "";
  return aTime === bTime ? b.mtimeMs - a.mtimeMs : aTime < bTime ? 1 : -1;
};

interface ScannedFile {
  readonly filePath: string;
  readonly mtimeMs: number;
  readonly matched: boolean;
  readonly first: Record<string, unknown> | null;
}

const scanFiles = (files: ReadonlyArray<string>, cwd?: { readonly path: string; readonly source: FileSource }) =>
  Effect.forEach(
    files,
    (filePath) =>
      Effect.gen(function* () {
        const mtimeMs = yield* mtimeOf(filePath);
        if (mtimeMs === null) return [];
        const scanned = yield* scanFile(filePath, cwd);
        return [{ filePath, mtimeMs, ...scanned } satisfies ScannedFile];
      }),
    { concurrency: 16 },
  ).pipe(Effect.map((groups) => groups.flat()));

function sessionFiles(source: FileSource, scanned: ReadonlyArray<ScannedFile>): Array<SessionFile> {
  if (source === "claude") {
    return scanned.flatMap((file) => {
      if (!file.matched) return [];
      const sessionId = baseName(file.filePath);
      return [{ source, sessionId, ref: makeRef(source, sessionId), filePath: file.filePath, mtimeMs: file.mtimeMs, hidden: null }];
    });
  }
  if (source === "pi") {
    return scanned.flatMap((file) => {
      if (!file.matched) return [];
      const sessionId = piSessionId(file.filePath, file.first);
      const parent = file.first?.parentSession;
      return [
        {
          source,
          sessionId,
          ref: makeRef(source, sessionId),
          filePath: file.filePath,
          mtimeMs: file.mtimeMs,
          hidden: typeof parent === "string" && parent.trim() !== "" ? ("child" as const) : null,
        },
      ];
    });
  }
  // A rewound thread continues in a newer rollout that inherits the older one, so the newest rollout stands for the thread.
  const threads = new Map<string, { newest: ScannedFile; matched: boolean }>();
  for (const file of scanned) {
    if (codexSourceKind(file.first) === "subagent") continue;
    const key = rolloutKey(file.filePath);
    if (key === undefined) continue;
    const thread = threads.get(key.threadId);
    threads.set(key.threadId, {
      newest: thread === undefined || byNewestRollout(file, thread.newest) < 0 ? file : thread.newest,
      matched: (thread?.matched ?? false) || file.matched,
    });
  }
  return [...threads].flatMap(([threadId, thread]) =>
    thread.matched
      ? [
          {
            source,
            sessionId: threadId,
            ref: makeRef(source, threadId),
            filePath: thread.newest.filePath,
            mtimeMs: thread.newest.mtimeMs,
            hidden: codexSourceKind(thread.newest.first) === "exec" ? ("exec" as const) : null,
          },
        ]
      : [],
  );
}

const codexRolloutPaths = Effect.fn("discover.codexRolloutPaths")(function* () {
  const files = yield* codexFiles();
  return new Map(
    files.flatMap((filePath) => {
      const key = rolloutKey(filePath);
      return key === undefined ? [] : [[key.rolloutId, filePath] as const];
    }),
  );
});

export type LoadResult =
  | { readonly kind: "loaded"; readonly session: LoadedSession }
  | { readonly kind: "empty"; readonly file: SessionFile }
  | { readonly kind: "skipped"; readonly file: SessionFile; readonly reason: string };

const READ_ATTEMPTS = 3;

export const loadSession = Effect.fn("discover.loadSession")(function* (
  file: SessionFile,
  codexRollouts?: ReadonlyMap<string, string>,
) {
  if (file.source === "opencode") return yield* loadOpenCode(file);
  const source = toScannerSource(file.source);
  for (let attempt = 0; attempt < READ_ATTEMPTS; attempt++) {
    const stats = yield* statOption(file.filePath);
    if (Option.isNone(stats) || stats.value.type !== "File") {
      return { kind: "skipped", file, reason: "missing" } satisfies LoadResult;
    }
    const identity = transcriptIdentity(file.filePath, stats.value);
    const decompressionBudget = { bytesRemaining: MAX_IMPORT_BYTES };
    const snapshot = yield* readTranscript(file.filePath, identity, source, decompressionBudget);
    if (snapshot === null) {
      const after = yield* statOption(file.filePath);
      const changed =
        Option.isSome(after) &&
        JSON.stringify(transcriptIdentity(file.filePath, after.value)) !== JSON.stringify(identity);
      if (changed) continue;
      return {
        kind: "skipped",
        file,
        reason: "unreadable, or over the 32 MiB selected-history limit",
      } satisfies LoadResult;
    }
    let records = snapshot.records;
    if (file.source === "codex") {
      const rollouts = codexRollouts ?? (yield* codexRolloutPaths());
      const inherited = yield* readCodexHistoryBase(
        (rolloutId) => rollouts.get(rolloutId),
        snapshot.records,
        snapshot.historyBytes,
        { bytesRemaining: MAX_IMPORT_BYTES - identity.size },
        decompressionBudget,
      );
      if (inherited !== null) records = [...inherited, ...records];
    }
    const lastActiveAtMs = identity.mtimeMs ?? file.mtimeMs;
    const thread = parseAgentSessionRecords(
      {
        source,
        providerInstanceId: ProviderInstanceId.make(source),
        fallbackSessionId: baseName(file.filePath),
        lastActiveAtMs,
      },
      records,
      snapshot.claudeFields,
      snapshot.droppedMessageCount,
    );
    if (thread === null || thread === "empty") return { kind: "empty", file } satisfies LoadResult;
    const names = file.source === "codex" ? yield* readCodexThreadNames((yield* roots()).codexHome) : undefined;
    return {
      kind: "loaded",
      session: {
        file,
        thread,
        title: names?.get(thread.providerSessionId) ?? thread.title,
        cwd: Option.getOrNull(snapshot.cwd),
      },
    } satisfies LoadResult;
  }
  return { kind: "skipped", file, reason: "kept changing while it was read" } satisfies LoadResult;
});

export const discoverSessions = Effect.fn("discover.discoverSessions")(function* (input: {
  readonly cwd: string;
  readonly from?: Source | undefined;
  readonly newestOnly?: boolean;
}) {
  const sources = input.from === undefined ? SOURCES : [input.from];
  const loaded: Array<LoadedSession> = [];
  const skipped: Array<{ readonly ref: string; readonly filePath: string; readonly reason: string }> = [];
  for (const source of sources) {
    const own = ownSessionId(source);
    let results: LoadResult[];
    if (source === "opencode") {
      const listed = yield* Effect.result(listOpenCode(input.cwd));
      if (listed._tag === "Failure") {
        if (input.from === "opencode") return yield* Effect.fail(userError(listed.failure));
        continue;
      }
      const files = listed.success.filter((file) => file.sessionId !== own);
      if (input.newestOnly) {
        // Each export starts a process. Stop at the first usable session for build and to.
        results = [];
        for (const file of files) {
          const result = yield* loadOpenCode(file, input.cwd);
          results.push(result);
          if (result.kind === "loaded") break;
        }
      } else {
        results = yield* Effect.forEach(files, (file) => loadOpenCode(file, input.cwd), { concurrency: 4 });
      }
    } else {
      const scanned = yield* scanFiles(yield* filesOf(source), { path: input.cwd, source });
      const files = sessionFiles(source, scanned).filter((file) => file.sessionId !== own);
      const rollouts = source === "codex" ? yield* codexRolloutPaths() : undefined;
      results = yield* Effect.forEach(files, (file) => loadSession(file, rollouts), { concurrency: 4 });
    }
    for (const result of results) {
      if (result.kind === "loaded") loaded.push(result.session);
      if (result.kind === "skipped") {
        skipped.push({ ref: result.file.ref, filePath: result.file.filePath, reason: result.reason });
      }
    }
  }
  return {
    sessions: loaded.toSorted((a, b) => b.file.mtimeMs - a.file.mtimeMs),
    skipped,
  };
});

export const resolveRef = Effect.fn("discover.resolveRef")(function* (ref: string) {
  const { source, sessionId } = yield* Effect.try({
    try: () => parseRef(ref),
    catch: (cause) => userError(cause instanceof Error ? cause.message : String(cause)),
  });
  if (source === "opencode") return openCodeFile(sessionId);
  const files = yield* filesOf(source);
  const candidates =
    source === "claude"
      ? files.filter((filePath) => baseName(filePath) === sessionId)
      : source === "codex"
        ? files.filter((filePath) => rolloutKey(filePath)?.threadId === sessionId)
        : files.filter((filePath) => filePath.endsWith(`_${sessionId}.jsonl`) || baseName(filePath) === sessionId);
  // A renamed Pi file keeps its session ID only in its header, which is where discovery reads it.
  const scanned =
    source === "pi" && candidates.length === 0
      ? (yield* scanFiles(files)).filter((file) => piSessionId(file.filePath, file.first) === sessionId)
      : yield* scanFiles(candidates);
  const newest = scanned.toSorted(source === "codex" ? byNewestRollout : (a, b) => b.mtimeMs - a.mtimeMs)[0];
  if (newest === undefined) return yield* Effect.fail(userError(`No session file found for ${ref}.`));
  return {
    source,
    sessionId,
    ref: makeRef(source, sessionId),
    filePath: newest.filePath,
    mtimeMs: newest.mtimeMs,
    hidden:
      source === "codex" && codexSourceKind(newest.first) === "exec"
        ? ("exec" as const)
        : source === "pi" && typeof newest.first?.parentSession === "string" && newest.first.parentSession.trim() !== ""
          ? ("child" as const)
          : null,
  } satisfies SessionFile;
});

export { codexRolloutPaths, rolloutKey, scanFile, filesOf };
