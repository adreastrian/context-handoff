import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

import {
  codexRolloutPaths,
  filesOf,
  resolveRef,
  rolloutKey,
  scanFile,
  toScannerSource,
  userError,
  type FileSource,
} from "./discover.ts";
import { exportOpenCode } from "./opencode.ts";
import { stripCodexPreamble } from "./messages.ts";
import { createTranscriptJsonReader } from "./upstream/sessionJson.ts";
import {
  claudeVisibleText,
  decodeTranscriptValue,
  extractText,
  isPiConversationRecord,
  recordItemId,
  selectTranscriptPath,
  transcriptChunkReader,
  transcriptOrdinalKey,
  type DecodedTranscriptRecord,
} from "./upstream/sessionScanner.ts";

const CHUNK_BYTES = 1024 * 1024;
const MAX_RECORD_SELECTED_BYTES = 32 * 1024 * 1024;

// Visits every line of a transcript, compressed or not, as byte segments.
const forEachLine = Effect.fn("read.forEachLine")(function* (
  filePath: string,
  visit: {
    readonly segment: (line: number, bytes: Uint8Array) => void;
    readonly end: (line: number) => boolean;
  },
) {
  const fileSystem = yield* FileSystem.FileSystem;
  yield* Effect.scoped(
    Effect.gen(function* () {
      const file = yield* fileSystem.open(filePath, { flag: "r" });
      const readChunk = yield* transcriptChunkReader(file, filePath);
      let line = 0;
      let pending = false;
      const consume = (chunk: Uint8Array) => {
        let start = 0;
        while (start < chunk.byteLength) {
          const newline = chunk.indexOf(10, start);
          const end = newline === -1 ? chunk.byteLength : newline;
          visit.segment(line, chunk.subarray(start, end));
          pending = true;
          if (newline === -1) break;
          pending = false;
          if (!visit.end(line)) return false;
          line += 1;
          start = newline + 1;
        }
        return true;
      };
      while (true) {
        const next = yield* readChunk(CHUNK_BYTES);
        if (Option.isNone(next)) break;
        if (!(yield* Effect.try({ try: () => consume(next.value), catch: (cause) => cause }))) return;
      }
      if (pending) yield* Effect.try({ try: () => visit.end(line), catch: (cause) => cause });
    }),
  );
});

// Lines whose bytes contain the needle; a cheap pass before parsing only those lines.
const linesContaining = Effect.fn("read.linesContaining")(function* (filePath: string, needle: Buffer) {
  const lines: Array<number> = [];
  let tail = Buffer.alloc(0);
  let hit = false;
  yield* forEachLine(filePath, {
    segment: (_line, bytes) => {
      if (hit) return;
      const window = Buffer.concat([tail, bytes]);
      hit = window.includes(needle);
      tail = Buffer.from(window.subarray(Math.max(0, window.length - needle.length + 1)));
    },
    end: (line) => {
      if (hit) lines.push(line);
      hit = false;
      tail = Buffer.alloc(0);
      return true;
    },
  });
  return lines;
});

const parseLines = Effect.fn("read.parseLines")(function* (
  filePath: string,
  source: FileSource,
  lines: ReadonlySet<number>,
) {
  const ordinalKey = transcriptOrdinalKey(toScannerSource(source), filePath);
  const last = Math.max(...lines);
  const records: Array<DecodedTranscriptRecord> = [];
  let selected = 0;
  const reserve = (bytes: number) => {
    selected += bytes;
    if (selected > MAX_RECORD_SELECTED_BYTES) throw new Error("The item exceeds the 32 MiB read limit.");
  };
  let reader = createTranscriptJsonReader(reserve, selectTranscriptPath);
  let decoder = new TextDecoder();
  yield* forEachLine(filePath, {
    segment: (line, bytes) => {
      if (lines.has(line)) reader.write(decoder.decode(bytes, { stream: true }));
    },
    end: (line) => {
      if (lines.has(line)) {
        reader.write(decoder.decode());
        const decoded = decodeTranscriptValue(reader.finish());
        if (Option.isSome(decoded)) records.push({ ...decoded.value, ordinal: `${ordinalKey}:${line}` });
        reader = createTranscriptJsonReader(reserve, selectTranscriptPath);
        decoder = new TextDecoder();
        selected = 0;
      }
      return line < last;
    },
  });
  return records;
});

function itemText(source: FileSource, record: DecodedTranscriptRecord) {
  if (source === "claude") {
    const role = record.type === "user" || record.type === "assistant" ? record.type : (record.type ?? "record");
    return { role, text: claudeVisibleText(record).text };
  }
  if (source === "pi") {
    if (isPiConversationRecord(record)) return { role: record.message.role, text: extractText(record.message.content) };
    return { role: record.message?.role ?? record.type ?? "record", text: extractText(record.message?.content) };
  }
  if (record.type === "event_msg" && record.payload?.type === "user_message") {
    return { role: "user", text: stripCodexPreamble(record.payload.message ?? "") };
  }
  const role = record.payload?.role ?? record.payload?.type ?? record.type ?? "record";
  const text = extractText(record.payload?.content);
  return { role, text: role === "user" ? stripCodexPreamble(text) : text };
}

const ORDINAL = /^(.+):(\d+)$/;

// Files that can hold the item, most likely first: an ordinal names its file, otherwise a Codex thread spans its rollouts and their history bases.
const candidateFiles = Effect.fn("read.candidateFiles")(function* (source: FileSource, sessionFilePath: string, sessionId: string, itemId: string) {
  const ordinal = ORDINAL.exec(itemId);
  if (source !== "codex") {
    return ordinal?.[1] === "line" ? [{ filePath: sessionFilePath, line: Number(ordinal[2]) }] : [{ filePath: sessionFilePath }];
  }
  const rollouts = yield* codexRolloutPaths();
  const ordinalPath = ordinal === null ? undefined : rollouts.get(ordinal[1]!);
  if (ordinal !== null && ordinalPath !== undefined) return [{ filePath: ordinalPath, line: Number(ordinal[2]) }];
  const files: Array<{ readonly filePath: string }> = [];
  const seen = new Set<string>();
  const add = (filePath: string | undefined) => {
    if (filePath === undefined || seen.has(filePath)) return false;
    seen.add(filePath);
    files.push({ filePath });
    return true;
  };
  add(sessionFilePath);
  for (const filePath of (yield* filesOf("codex")).toSorted().toReversed()) {
    if (rolloutKey(filePath)?.threadId === sessionId) add(filePath);
  }
  for (let index = 0; index < files.length; index++) {
    const { first } = yield* scanFile(files[index]!.filePath);
    const payload = first?.type === "session_meta" ? first.payload : undefined;
    const base = typeof payload === "object" && payload !== null ? (payload as Record<string, unknown>).history_base : undefined;
    const baseId = typeof base === "object" && base !== null ? (base as Record<string, unknown>).thread_id : undefined;
    if (typeof baseId === "string") add(rollouts.get(baseId));
  }
  return files;
});

export const readItem = Effect.fn("read.readItem")(function* (input: {
  readonly ref: string;
  readonly itemId: string;
  readonly offset: number;
  readonly maxChars: number;
}) {
  const session = yield* resolveRef(input.ref);
  const slice = (role: string, text: string) => {
    const offset = Math.max(0, input.offset);
    const end = Math.min(text.length, offset + Math.max(1, input.maxChars));
    return {
      ref: session.ref,
      itemId: input.itemId,
      role,
      offset,
      totalChars: text.length,
      text: text.slice(offset, end),
      nextOffset: end < text.length ? end : null,
    };
  };
  const source = session.source;
  if (source === "opencode") {
    const data = yield* exportOpenCode(session).pipe(Effect.mapError(userError));
    const item = data.messages.find((message) => message.itemId === input.itemId);
    if (!item) return yield* Effect.fail(userError(`No item ${input.itemId} in ${session.ref}.`));
    return slice(item.role, item.text);
  }
  const candidates = yield* candidateFiles(source, session.filePath, session.sessionId, input.itemId);
  for (const candidate of candidates) {
    const records = yield* Effect.gen(function* () {
      const lines =
        "line" in candidate && candidate.line !== undefined
          ? [candidate.line]
          : yield* linesContaining(candidate.filePath, Buffer.from(JSON.stringify(input.itemId)));
      return lines.length === 0 ? [] : yield* parseLines(candidate.filePath, source, new Set(lines));
    }).pipe(
      Effect.mapError((cause) =>
        userError(`Could not read ${candidate.filePath}: ${cause instanceof Error ? cause.message : String(cause)}`),
      ),
    );
    const record = records.find((entry) => recordItemId(entry) === input.itemId);
    if (record === undefined) continue;
    const { role, text } = itemText(source, record);
    return slice(role, text);
  }
  return yield* Effect.fail(userError(`No item ${input.itemId} in ${session.ref}.`));
});
