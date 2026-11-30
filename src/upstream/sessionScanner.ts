// Ported from t3code: apps/server/src/project/AgentSessionScanner.ts (56-65, 77, 88-94, 111-161, 164-173, 185, 192-201, 204-234, 317-871, 890-961, 1018-1046, 1396-1545, 1547-1568, 2312-2350) at af4208eb0a
import * as NodeZlib from "node:zlib";

// local: copies of the @t3tools/contracts and @t3tools/shared pieces this file uses.
import * as NodeStream from "@effect/platform-node/NodeStream";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Pull from "effect/Pull";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  createTranscriptJsonReader,
  createTranscriptJsonSelector,
  TranscriptJsonLimitError,
} from "./sessionJson.ts";

// local: copied from @t3tools/contracts (providerInstance.ts, agentSessions.ts) and @t3tools/shared/assistantCitations.
export const ProviderInstanceId = Schema.String.pipe(Schema.brand("ProviderInstanceId"));
export type ProviderInstanceId = typeof ProviderInstanceId.Type;
export type AgentSessionSource = "claudeAgent" | "codex" | "pi";
function splitsSurrogatePair(text: string, offset: number): boolean {
  const before = text.charCodeAt(offset - 1);
  const after = text.charCodeAt(offset);
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
}

const TRANSCRIPT_PREFIX_BYTES = 32 * 1024;

class TranscriptParseError extends Schema.TaggedError<TranscriptParseError>()(
  "TranscriptParseError",
  { filePath: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not parse the transcript at ${this.filePath}.`;
  }
}

const MAX_CODEX_SESSION_INDEX_BYTES = 1024 * 1024;
// Screenshot-heavy transcripts can reach GiB; select fields while streaming to avoid allocating payloads.
const MAX_IMPORTED_TRANSCRIPT_BYTES = 4 * 1024 * 1024 * 1024;
const MAX_IMPORTED_MESSAGES = 200;
const MAX_IMPORT_HISTORY_BYTES = 32 * 1024 * 1024;
const MAX_IMPORT_BYTES = 4 * 1024 * 1024 * 1024;
const MAX_IMPORT_TRANSCRIPTS = 100;
const MAX_IMPORT_RECORDS = 100_000;

const TranscriptContentBlock = Schema.Struct({
  type: Schema.optional(Schema.String),
  text: Schema.optional(Schema.String),
});

const TranscriptMessage = Schema.Struct({
  role: Schema.optional(Schema.String),
  content: Schema.optional(Schema.Union([Schema.String, Schema.Array(TranscriptContentBlock)])),
  model: Schema.optional(Schema.String),
});

const CodexTurnMetadata = Schema.Struct({
  turn_id: Schema.optional(Schema.Union([Schema.String, Schema.Null])),
});

const TranscriptRecord = Schema.Struct({
  type: Schema.optional(Schema.String),
  // local: Claude Code's record ID, the item ID that `read` takes.
  uuid: Schema.optional(Schema.String),
  // Pi entries form a tree through id/parentId; session_info entries carry its name.
  id: Schema.optional(Schema.String),
  parentId: Schema.optional(Schema.NullOr(Schema.String)),
  name: Schema.optional(Schema.String),
  timestamp: Schema.optional(Schema.String),
  cwd: Schema.optional(Schema.String),
  sessionId: Schema.optional(Schema.String),
  aiTitle: Schema.optional(Schema.String),
  customTitle: Schema.optional(Schema.String),
  isSidechain: Schema.optional(Schema.Boolean),
  isMeta: Schema.optional(Schema.Boolean),
  isCompactSummary: Schema.optional(Schema.Boolean),
  message: Schema.optional(TranscriptMessage),
  payload: Schema.optional(
    Schema.Struct({
      id: Schema.optional(Schema.String),
      session_id: Schema.optional(Schema.String),
      type: Schema.optional(Schema.String),
      role: Schema.optional(Schema.String),
      message: Schema.optional(Schema.String),
      model: Schema.optional(Schema.String),
      cwd: Schema.optional(Schema.String),
      history_base: Schema.optional(Schema.Unknown),
      content: Schema.optional(Schema.Array(TranscriptContentBlock)),
      internal_chat_message_metadata_passthrough: Schema.optional(Schema.Unknown),
    }),
  ),
});

const CodexSessionIndexEntry = Schema.Struct({
  id: Schema.String,
  thread_name: Schema.String,
});

const decodeTranscriptRecord = Schema.decodeUnknownOption(Schema.fromJsonString(TranscriptRecord));
const decodeTranscriptValue = Schema.decodeUnknownOption(TranscriptRecord);
const decodePiEntryLinks = Schema.decodeUnknownOption(
  Schema.Struct({
    type: TranscriptRecord.fields.type,
    id: TranscriptRecord.fields.id,
    parentId: TranscriptRecord.fields.parentId,
  }),
);
const selectTranscriptPath = createTranscriptJsonSelector(TranscriptRecord);
const decodeCodexTurnMetadata = Schema.decodeUnknownOption(CodexTurnMetadata);
const decodeCodexHistoryBase = Schema.decodeUnknownOption(
  Schema.Struct({ thread_id: Schema.String, end_byte_offset: Schema.Number }),
);
// Original rollouts end in their thread ID, rewound ones in `<thread ID>_<rollout ID>`.
const CODEX_ROLLOUT_ID_PATTERN =
  /-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}))?\.jsonl(?:\.zst)?$/i;
// Codex zstd-compresses older rollouts; their byte limits and offsets count decompressed bytes.
const COMPRESSED_TRANSCRIPT_SUFFIX = ".jsonl.zst";
const isCompressedTranscript = (filePath: string) =>
  filePath.endsWith(COMPRESSED_TRANSCRIPT_SUFFIX);

const decodeCodexSessionIndexEntry = Schema.decodeUnknownOption(
  Schema.fromJsonString(CodexSessionIndexEntry),
);

// local: ordinal names the record's line in its file, the item ID of a record that has none.
type DecodedTranscriptRecord = typeof TranscriptRecord.Type & { readonly ordinal?: string };

interface AgentSessionTranscriptMetadata {
  readonly source: AgentSessionSource;
  readonly providerInstanceId: ProviderInstanceId;
  readonly fallbackSessionId: string;
  readonly lastActiveAtMs: number;
}

export interface AgentSessionThreadMessage {
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly createdAt: string;
  // local: the record's item ID.
  readonly itemId: string;
}

export interface AgentSessionThread {
  readonly source: AgentSessionSource;
  readonly providerInstanceId: ProviderInstanceId;
  readonly providerSessionId: string;
  readonly title: string;
  readonly model: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly messages: ReadonlyArray<AgentSessionThreadMessage>;
  readonly omittedMessageCount: number;
}


function splitTranscriptRecords(contents: string, limit: number): string[] {
  const records = contents.endsWith("\n") ? contents.slice(0, -1) : contents;
  return records.split("\n", limit);
}

function isTextContentBlock(block: typeof TranscriptContentBlock.Type): boolean {
  return block.type === "text" || block.type === "input_text" || block.type === "output_text";
}

const trimBlankLines = (text: string) => text.replace(/^\s*\n/, "").trimEnd();

function extractText(
  content: string | ReadonlyArray<typeof TranscriptContentBlock.Type> | undefined,
): string {
  if (typeof content === "string") return trimBlankLines(content);
  if (content === undefined) return "";
  return content
    .filter(isTextContentBlock)
    .map((block) => trimBlankLines(block.text ?? ""))
    .filter((text) => text.length > 0)
    .join("\n");
}

function normalizeTimestamp(value: string | undefined, fallback: string): string {
  if (value === undefined) return fallback;
  const parsed = DateTime.make(value);
  return Option.isSome(parsed) ? DateTime.formatIso(parsed.value) : fallback;
}

function codexTurnId(metadata: unknown): string | null {
  const decoded = decodeCodexTurnMetadata(metadata);
  if (
    Option.isNone(decoded) ||
    typeof decoded.value.turn_id !== "string" ||
    decoded.value.turn_id.trim().length === 0
  ) {
    return null;
  }
  return decoded.value.turn_id;
}

function isHiddenClaudeRecord(record: DecodedTranscriptRecord): boolean {
  return record.isSidechain === true || record.isMeta === true || record.isCompactSummary === true;
}

// Claude repeats session fields on records that need not be retained.
interface ClaudeFields {
  readonly sessionId: string | undefined;
  readonly title: string | undefined;
  readonly customTitle: string | null;
  readonly model: string | undefined;
}

const emptyClaudeFields: ClaudeFields = {
  sessionId: undefined,
  title: undefined,
  customTitle: null,
  model: undefined,
};

// Claude Code's model name for its own local errors, such as "Invalid API key".
const CLAUDE_SYNTHETIC_MODEL = "<synthetic>";

function foldClaudeFields(fields: ClaudeFields, record: DecodedTranscriptRecord): ClaudeFields {
  if (isHiddenClaudeRecord(record)) return fields;
  const model = record.message?.model?.trim();
  return {
    sessionId: record.sessionId?.trim() || fields.sessionId,
    title: claudeTitle(record.aiTitle) ?? fields.title,
    // Claude flushes the AI title after the user's rename; an empty rename clears it.
    customTitle:
      record.customTitle === undefined
        ? fields.customTitle
        : (claudeTitle(record.customTitle) ?? null),
    // Not a model ID that can be selected when the imported session resumes.
    model: model && model !== CLAUDE_SYNTHETIC_MODEL ? model : fields.model,
  };
}

// Codex records setup context as user text ahead of the real request. Skip
// these leading blocks when deriving a title; imported messages keep them.
const CODEX_TITLE_PREAMBLE =
  /^(?:\s*(?:<(recommended_plugins|environment_context|user_instructions|INSTRUCTIONS|in-app-browser-context|external_codex_apps_open_page)(?:\s[^>]*)?>[\s\S]*?<\/\1>|# AGENTS\.md instructions\b[^\n]*|## My request for Codex:))+/;

// Codex appends an entry per rename; like Codex, the newest nonempty name wins.
function parseCodexThreadNames(contents: string): ReadonlyMap<string, string> {
  const names = new Map<string, string>();
  for (const line of contents.split("\n")) {
    const entry = Option.getOrUndefined(decodeCodexSessionIndexEntry(line));
    const name = entry?.thread_name.trim();
    if (entry !== undefined && name) names.set(entry.id, name);
  }
  return names;
}

// A rewound paginated Codex thread continues in a new rollout that inherits a
// byte prefix of the rollout it replaced.
function codexHistoryBase(records: ReadonlyArray<DecodedTranscriptRecord>) {
  const base = Option.getOrUndefined(
    decodeCodexHistoryBase(
      records.find((record) => record.type === "session_meta")?.payload?.history_base,
    ),
  );
  return base !== undefined &&
    Number.isSafeInteger(base.end_byte_offset) &&
    base.end_byte_offset >= 0
    ? base
    : undefined;
}

// Where the run of sticky `block` matches at the start of `text` ends.
function leadingBlocksEnd(text: string, block: RegExp): number {
  let end = 0;
  while (block.test(text)) {
    end = block.lastIndex;
  }
  return end;
}

// Claude Code records its own UI as user turns: slash commands, `!` shell runs and
// their output, task notifications. Keep what the user typed, as they typed it.
function claudeUiOutputEnd(text: string): number {
  return leadingBlocksEnd(
    text,
    /<(local-command-stdout|local-command-stderr|local-command-caveat|bash-stdout|bash-stderr)>[\s\S]*?<\/\1>\s*/y,
  );
}

// Shell payloads can print closing tags verbatim, so a complete envelope is
// judged by its outer tags; prose after a quoted block stays visible.
function isClaudeShellOutput(text: string): boolean {
  if (text.startsWith("<bash-stderr>")) return text.endsWith("</bash-stderr>");
  if (!text.startsWith("<bash-stdout>")) return false;
  return (
    text.endsWith("</bash-stdout>") ||
    (text.endsWith("</bash-stderr>") && /<\/bash-stdout>\s*<bash-stderr>/.test(text))
  );
}

const CLAUDE_COMMAND_BLOCK = /<command-(name|message|args)>[\s\S]*?<\/command-\1>\s*/y;

/**
 * A slash command as typed. Its arguments may name the thread; a bare command
 * leaves that to a later prompt. Null for any other text.
 */
function claudeCommand(text: string): { readonly text: string; readonly titleText: string } | null {
  if (!/^<command-(?:name|message)>/.test(text)) return null;
  if (leadingBlocksEnd(text, CLAUDE_COMMAND_BLOCK) !== text.length) return null;
  const name =
    /<command-name>([^<]*)<\/command-name>/.exec(text)?.[1]?.trim() ||
    `/${/<command-message>([^<]*)<\/command-message>/.exec(text)?.[1]?.trim() ?? ""}`;
  const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1]?.trim() ?? "";
  return { text: args.length === 0 ? name : `${name} ${args}`, titleText: args };
}

/** What a Claude user turn shows the user typed, and the part of it that may name the thread. */
function claudeUserText(text: string): { readonly text: string; readonly titleText: string } {
  const outputEnd = claudeUiOutputEnd(text);
  if (
    outputEnd === text.length ||
    // Only Claude writes task notifications, sometimes with trailing markup of its own.
    text.startsWith("<task-notification>") ||
    isClaudeShellOutput(text) ||
    /^\[Request interrupted by user(?: for tool use)?\]$/.test(text)
  ) {
    return { text: "", titleText: "" };
  }
  const shellInput = /^<bash-input>([\s\S]*)<\/bash-input>$/.exec(text)?.[1];
  if (shellInput !== undefined) return { text: `!${shellInput}`, titleText: "" };
  return (
    claudeCommand(text) ?? {
      text,
      titleText: text.slice(outputEnd || leadingBlocksEnd(text, CLAUDE_COMMAND_BLOCK)),
    }
  );
}

function claudeVisibleText(record: DecodedTranscriptRecord) {
  const text = extractText(record.message?.content);
  return record.type === "user" ? claudeUserText(text) : { text, titleText: text };
}

/** Saved titles can be the raw markup of a user turn, such as the command that opened the session. */
function claudeTitle(title: string | undefined): string | undefined {
  const trimmed = title?.trim();
  if (!trimmed) return undefined;
  return claudeUserText(trimmed).text === trimmed ? trimmed : undefined;
}

// Agent-started sessions wrap the prompt in a `<wake reason=… current-time=…>`
// envelope; title them after the prompt inside it.
const WAKE_ENVELOPE = /^\s*<wake(?:\s[^>]*)?>([\s\S]*?)(?:<\/wake>|$)/;

function deriveTitle(source: AgentSessionSource, text: string): string | undefined {
  const request = (source === "codex" ? text.replace(CODEX_TITLE_PREAMBLE, "") : text).replace(
    WAKE_ENVELOPE,
    "$1",
  );
  const line = request.trim().split("\n")[0] ?? "";
  return line.slice(0, splitsSurrogatePair(line, 100) ? 99 : 100).trim() || undefined;
}

// Pi keeps abandoned branches in the file; its active branch runs from the last entry to the root.
function activePiBranch(
  records: ReadonlyArray<DecodedTranscriptRecord>,
): ReadonlyArray<DecodedTranscriptRecord> {
  const entries = records.filter((record) => record.type !== "session");
  const leaf = entries.at(-1);
  // Version 1 sessions predate the tree and are linear.
  if (leaf?.id === undefined) return entries;
  const byId = new Map(
    entries.flatMap((entry) => (entry.id === undefined ? [] : [[entry.id, entry] as const])),
  );
  const branch: Array<DecodedTranscriptRecord> = [];
  for (
    let entry: DecodedTranscriptRecord | undefined = leaf;
    entry !== undefined && branch.length < entries.length;
    entry = entry.parentId ? byId.get(entry.parentId) : undefined
  ) {
    branch.push(entry);
  }
  return branch.toReversed();
}

function isPiConversationRecord(
  record: DecodedTranscriptRecord,
): record is DecodedTranscriptRecord & {
  readonly message: typeof TranscriptMessage.Type & { readonly role: "user" | "assistant" };
} {
  return (
    record.type === "message" &&
    (record.message?.role === "user" || record.message?.role === "assistant")
  );
}

export function parseAgentSessionTranscript(
  input: AgentSessionTranscriptMetadata & {
    readonly contents: string;
  },
  lines = splitTranscriptRecords(input.contents, MAX_IMPORT_RECORDS + 1),
): AgentSessionThread | null {
  if (lines.length > MAX_IMPORT_RECORDS) return null;
  // local: number records by line, as readTranscript does.
  const records = lines.flatMap((line, index) =>
    Option.toArray(decodeTranscriptRecord(line)).map((record) => ({
      ...record,
      ordinal: `line:${index}`,
    })),
  );
  const claudeFields =
    input.source === "claudeAgent"
      ? records.reduce(foldClaudeFields, emptyClaudeFields)
      : emptyClaudeFields;
  const thread = parseAgentSessionRecords(input, records, claudeFields, 0);
  return thread === "empty" ? null : thread;
}

function parseAgentSessionRecords(
  input: AgentSessionTranscriptMetadata,
  records: ReadonlyArray<DecodedTranscriptRecord>,
  claudeFields: ClaudeFields,
  droppedMessageCount: number,
): AgentSessionThread | "empty" | null {
  const fallbackTimestamp = DateTime.formatIso(DateTime.makeUnsafe(input.lastActiveAtMs));
  // Claude filenames are session IDs. Codex rollout filenames include extra
  // timestamp text, so only transcript metadata can provide a resumable ID.
  let providerSessionId =
    input.source === "codex"
      ? ""
      : input.source === "pi"
        ? records.find((record) => record.type === "session")?.id?.trim() || input.fallbackSessionId
        : (claudeFields.sessionId ?? input.fallbackSessionId);
  // Pi titles a session by its latest session_info on any branch; an empty name clears it.
  const title =
    input.source === "pi"
      ? records.findLast((record) => record.type === "session_info")?.name?.trim() || null
      : (claudeFields.title ?? null);
  let model = claudeFields.model ?? null;
  let derivedTitle: string | undefined;
  // Names a session whose only request was a bare command, such as `/review`.
  let bareCommandTitle: string | undefined;
  let hasAssistantMessage = false;
  let hasClaudeSyntheticReply = false;
  let hasClaudeModelReply = false;
  let hasCodexSessionId = false;
  const messages: Array<AgentSessionThreadMessage & { readonly codexResponseUser: boolean }> = [];
  let firstUserMessage:
    | (AgentSessionThreadMessage & { readonly codexResponseUser: boolean })
    | undefined;
  const canonicalCodexResponseUserIndices = new Set<number>();
  let canonicalUserTextsInTurn = new Set<string>();
  let responseUsersInTurn: Array<{
    readonly index: number;
    readonly turnId: string;
    readonly text: string;
  }> = [];
  const finishCodexTurn = () => {
    const canonicalTurnIds = new Set(
      responseUsersInTurn.flatMap((responseUser) =>
        canonicalUserTextsInTurn.has(responseUser.text) ? [responseUser.turnId] : [],
      ),
    );
    for (const responseUser of responseUsersInTurn) {
      if (canonicalTurnIds.has(responseUser.turnId)) {
        canonicalCodexResponseUserIndices.add(responseUser.index);
      }
    }
    canonicalUserTextsInTurn = new Set();
    responseUsersInTurn = [];
  };
  if (input.source === "codex") {
    let recordIndex = -1;
    for (const record of records) {
      recordIndex += 1;
      if (
        record.type === "response_item" &&
        record.payload?.type === "message" &&
        record.payload.role === "assistant"
      ) {
        finishCodexTurn();
        continue;
      }
      if (record.type === "event_msg" && record.payload?.type === "user_message") {
        const text = record.payload.message?.trim() ?? "";
        if (text.length > 0) canonicalUserTextsInTurn.add(text);
        continue;
      }
      if (
        record.type === "response_item" &&
        record.payload?.type === "message" &&
        record.payload.role === "user"
      ) {
        const turnId = codexTurnId(record.payload.internal_chat_message_metadata_passthrough);
        const text = extractText(record.payload.content);
        if (turnId !== null && text.length > 0) {
          responseUsersInTurn.push({ index: recordIndex, turnId, text: text.trim() });
        }
      }
    }
    finishCodexTurn();
  }

  let conversationMessageCount = 0;
  const retainMessage = (
    message: AgentSessionThreadMessage & { readonly codexResponseUser: boolean },
    titleText = message.text,
  ) => {
    if (firstUserMessage === undefined && message.role === "user") {
      firstUserMessage = message;
    }
    if (derivedTitle === undefined && message.role === "user") {
      derivedTitle = deriveTitle(input.source, titleText);
      bareCommandTitle ??= deriveTitle(input.source, message.text);
    }
    hasAssistantMessage ||= message.role === "assistant";
    conversationMessageCount += 1;
    messages.push(message);
    if (messages.length > MAX_IMPORTED_MESSAGES) messages.shift();
  };

  const hasMatchingCodexEventInTurn = (text: string) => {
    const comparisonText = text.trim();
    for (let index = messages.length - 1; index >= 0; index--) {
      const message = messages[index];
      if (message?.role === "assistant") return false;
      if (
        message?.role === "user" &&
        !message.codexResponseUser &&
        message.text.trim() === comparisonText
      ) {
        return true;
      }
    }
    return false;
  };

  let recordIndex = -1;
  for (const record of input.source === "pi" ? activePiBranch(records) : records) {
    recordIndex += 1;
    if (input.source === "pi") {
      if (!isPiConversationRecord(record)) continue;
      const text = extractText(record.message.content);
      if (text.length === 0) continue;
      retainMessage({
        role: record.message.role,
        text,
        createdAt: normalizeTimestamp(record.timestamp, fallbackTimestamp),
        codexResponseUser: false,
        // local: item ID
        itemId: recordItemId(record),
      });
      continue;
    }
    if (input.source === "claudeAgent") {
      if (isHiddenClaudeRecord(record)) continue;
      if (record.type !== "user" && record.type !== "assistant") continue;
      const { text, titleText } = claudeVisibleText(record);
      if (text.length === 0) continue;
      if (record.type === "assistant") {
        if (record.message?.model?.trim() === CLAUDE_SYNTHETIC_MODEL)
          hasClaudeSyntheticReply = true;
        else hasClaudeModelReply = true;
      }
      retainMessage(
        {
          role: record.type,
          text,
          createdAt: normalizeTimestamp(record.timestamp, fallbackTimestamp),
          codexResponseUser: false,
          // local: item ID
          itemId: recordItemId(record),
        },
        titleText,
      );
      continue;
    }

    if (record.type === "session_meta") {
      const sessionId = record.payload?.id?.trim() || record.payload?.session_id?.trim();
      if (!hasCodexSessionId && sessionId) {
        providerSessionId = sessionId;
        hasCodexSessionId = true;
      }
      continue;
    }
    if (record.type === "turn_context" && record.payload?.model?.trim()) {
      model = record.payload.model.trim();
      continue;
    }
    if (record.type === "event_msg" && record.payload?.type === "user_message") {
      const text = record.payload.message ?? "";
      if (text.trim().length === 0) continue;
      // Codex can duplicate prompts across formats; remove only matching response copies.
      for (let index = messages.length - 1; index >= 0; index--) {
        const message = messages[index];
        if (message?.role === "assistant") break;
        if (message?.codexResponseUser === true && message.text.trim() === text.trim()) {
          if (firstUserMessage === message) firstUserMessage = undefined;
          messages.splice(index, 1);
          conversationMessageCount -= 1;
          break;
        }
      }
      retainMessage({
        role: "user",
        text,
        createdAt: normalizeTimestamp(record.timestamp, fallbackTimestamp),
        codexResponseUser: false,
        // local: item ID
        itemId: recordItemId(record),
      });
      continue;
    }
    if (
      record.type !== "response_item" ||
      record.payload?.type !== "message" ||
      (record.payload.role !== "user" && record.payload.role !== "assistant")
    ) {
      continue;
    }

    const extractedText = extractText(record.payload.content);
    if (extractedText.length === 0) continue;
    if (record.payload.role === "user" && canonicalCodexResponseUserIndices.has(recordIndex)) {
      continue;
    }
    if (record.payload.role === "user" && hasMatchingCodexEventInTurn(extractedText)) {
      continue;
    }
    retainMessage({
      role: record.payload.role,
      text: extractedText,
      createdAt: normalizeTimestamp(record.timestamp, fallbackTimestamp),
      codexResponseUser: record.payload.role === "user",
      // local: item ID
      itemId: recordItemId(record),
    });
  }

  if (messages.length === 0 && droppedMessageCount === 0) return "empty";
  const visibleMessages = messages.map(
    ({ codexResponseUser: _codexResponseUser, ...message }) => message,
  );
  if (
    providerSessionId.trim().length === 0 ||
    firstUserMessage === undefined ||
    // A Claude session of bare commands such as `/clear` that no reply followed did nothing.
    (input.source === "claudeAgent" && derivedTitle === undefined && !hasAssistantMessage) ||
    // Nor did one whose only replies are Claude Code's own errors.
    (input.source === "claudeAgent" &&
      droppedMessageCount === 0 &&
      hasClaudeSyntheticReply &&
      !hasClaudeModelReply)
  ) {
    return null;
  }
  const firstUserMessageRetained = messages.includes(firstUserMessage);
  const { codexResponseUser: _codexResponseUser, ...visibleFirstUserMessage } = firstUserMessage;
  const retainedMessages = firstUserMessageRetained
    ? visibleMessages
    : [visibleFirstUserMessage, ...visibleMessages.slice(-(MAX_IMPORTED_MESSAGES - 1))];

  return {
    source: input.source,
    providerInstanceId: input.providerInstanceId,
    providerSessionId,
    title:
      claudeFields.customTitle ?? title ?? derivedTitle ?? bareCommandTitle ?? "Imported thread",
    model,
    createdAt: retainedMessages[0]?.createdAt ?? fallbackTimestamp,
    updatedAt: fallbackTimestamp,
    messages: retainedMessages,
    omittedMessageCount: conversationMessageCount + droppedMessageCount - retainedMessages.length,
  };
}

function extractDecodedCwd(record: DecodedTranscriptRecord): string | null {
  const cwd = record.cwd?.trim() || record.payload?.cwd?.trim();
  return cwd && cwd.length > 0 ? cwd : null;
}

function shouldRetainDecodedRecord(
  source: AgentSessionSource,
  record: DecodedTranscriptRecord,
): boolean {
  // Any Pi entry can be a link on the active branch.
  if (source === "pi") return true;
  if (source === "claudeAgent") {
    if (isHiddenClaudeRecord(record) || (record.type !== "user" && record.type !== "assistant")) {
      return false;
    }
    // Same rule as the parser, so Claude Code's own output never takes a history window slot.
    return claudeVisibleText(record).text.length > 0;
  }
  if (extractDecodedCwd(record) !== null) return true;
  return (
    record.type === "session_meta" ||
    record.type === "turn_context" ||
    (record.type === "event_msg" && record.payload?.type === "user_message") ||
    (record.type === "response_item" &&
      record.payload?.type === "message" &&
      (record.payload.role === "user" || record.payload.role === "assistant"))
  );
}

// The import shows only the first user message and the latest messages, so a
// long Claude session holds just those and counts the rest as dropped.
function createClaudeHistoryWindow() {
  const recent: Array<{ readonly record: DecodedTranscriptRecord; readonly bytes: number }> = [];
  let firstUser: DecodedTranscriptRecord | undefined;
  let droppedMessageCount = 0;
  return {
    // Takes a record shouldRetainDecodedRecord kept; returns the bytes it released.
    push: (record: DecodedTranscriptRecord, bytes: number): number => {
      if (firstUser === undefined && record.type === "user") firstUser = record;
      recent.push({ record, bytes });
      if (recent.length <= MAX_IMPORTED_MESSAGES) return 0;
      const evicted = recent.shift();
      if (evicted === undefined || evicted.record === firstUser) return 0;
      droppedMessageCount += 1;
      return evicted.bytes;
    },
    records: () => {
      const held = recent.map((entry) => entry.record);
      return firstUser === undefined || held.includes(firstUser) ? held : [firstUser, ...held];
    },
    droppedMessageCount: () => droppedMessageCount,
  };
}

// false stops metadata scanning for an excluded rollout, even if later records contain a cwd.
function extractCwd(parsed: unknown, source: AgentSessionSource): string | null | false {
  if (typeof parsed !== "object" || parsed === null) return null;

  const record = parsed as Record<string, unknown>;
  if (source === "pi") {
    return record.type === "session" && typeof record.cwd === "string"
      ? record.cwd.trim() || null
      : null;
  }
  if (typeof record.cwd === "string" && record.cwd.trim().length > 0) {
    return record.cwd;
  }
  const payload = record.payload;
  if (typeof payload === "object" && payload !== null) {
    if (source === "codex" && record.type === "session_meta") {
      const sessionSource = (payload as Record<string, unknown>).source;
      if (
        typeof sessionSource === "object" &&
        sessionSource !== null &&
        !Array.isArray(sessionSource) &&
        (Object.hasOwn(sessionSource, "subagent") || Object.hasOwn(sessionSource, "subAgent"))
      ) {
        return false;
      }
    }
    const nested = (payload as Record<string, unknown>).cwd;
    if (typeof nested === "string" && nested.trim().length > 0) {
      return nested;
    }
  }
  return null;
}

function transcriptIdentity(filePath: string, stats: FileSystem.File.Info) {
  return {
    filePath,
    size: Number(stats.size),
    mtimeMs: Option.match(stats.mtime, { onNone: () => null, onSome: (date) => date.getTime() }),
    device: Number(stats.dev),
    inode: Option.match(stats.ino, { onNone: () => null, onSome: String }),
    birthtimeMs: Option.match(stats.birthtime, {
      onNone: () => null,
      onSome: (date) => date.getTime(),
    }),
  };
}

// local: the AgentSessionImportSource fields from @t3tools/contracts that identify a file.
type TranscriptIdentity = {
  readonly filePath: string;
  readonly size: number;
  readonly mtimeMs: number | null;
  readonly device: number;
  readonly inode: string | number | null;
  readonly birthtimeMs: number | null;
};

const fileIdKey = (inode: TranscriptIdentity["inode"]) => (inode === null ? null : String(inode));

function sameTranscriptIdentity(left: TranscriptIdentity, right: TranscriptIdentity): boolean {
  // Unsafe legacy numbers may already have lost file ID precision.
  if (
    (typeof left.inode === "number" && !Number.isSafeInteger(left.inode)) ||
    (typeof right.inode === "number" && !Number.isSafeInteger(right.inode))
  ) {
    return false;
  }
  return (
    left.filePath === right.filePath &&
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.device === right.device &&
    fileIdKey(left.inode) === fileIdKey(right.inode) &&
    left.birthtimeMs === right.birthtimeMs
  );
}

// local: moved to module scope from the scanner service, with its FileSystem dependency.
const statOption = (target: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    return yield* fileSystem.stat(target).pipe(Effect.asSome, Effect.orElseSucceed(Option.none));
  });

const transcriptChunkReader = Effect.fn("AgentSessionScanner.transcriptChunkReader")(function* (
  file: FileSystem.File,
  filePath: string,
) {
  // local: module scope, so the FileSystem comes from the context.
  const fileSystem = yield* FileSystem.FileSystem;
  if (!isCompressedTranscript(filePath)) return (size: number) => file.readAlloc(size);
  const pull = yield* Stream.toPull(
    fileSystem
      .stream(filePath)
      .pipe(NodeStream.pipeThroughSimple(() => NodeZlib.createZstdDecompress())),
  );
  let pending: Array<Uint8Array> = [];
  let done = false;
  // Untraced: called once per chunk inside the caller's traced read.
  return Effect.fnUntraced(function* (size: number) {
    while (pending.length === 0) {
      if (done) return Option.none<Uint8Array>();
      const next = yield* pull.pipe(Pull.catchDone(() => Effect.undefined));
      if (next === undefined) done = true;
      else pending = [...next];
    }
    const chunk = pending.shift();
    if (chunk === undefined) return Option.none<Uint8Array>();
    if (chunk.byteLength > size) pending.unshift(chunk.subarray(size));
    return Option.some(chunk.subarray(0, size));
  });
});

const readTranscript = Effect.fn("AgentSessionScanner.readTranscript")(function* (
  filePath: string,
  expected: ReturnType<typeof transcriptIdentity>,
  source: AgentSessionSource,
  decompressionBudget: { bytesRemaining: number },
  prefix?: { readonly endByteOffset: number; readonly historyBytes: number },
) {
  // local: module scope, so the FileSystem comes from the context.
  const fileSystem = yield* FileSystem.FileSystem;
  const compressed = isCompressedTranscript(filePath);
  const readToEnd = compressed && prefix === undefined;
  const readBytes =
    prefix?.endByteOffset ??
    (compressed
      ? Math.min(MAX_IMPORTED_TRANSCRIPT_BYTES, decompressionBudget.bytesRemaining)
      : expected.size);
  if ((!compressed && readBytes > expected.size) || readBytes > MAX_IMPORTED_TRANSCRIPT_BYTES) {
    return null;
  }

  return yield* Effect.scoped(
    fileSystem.open(filePath, { flag: "r" }).pipe(
      Effect.flatMap((file) =>
        Effect.gen(function* () {
          if (!sameTranscriptIdentity(expected, transcriptIdentity(filePath, yield* file.stat))) {
            return null;
          }
          const readChunk = yield* transcriptChunkReader(file, filePath);
          const records: Array<DecodedTranscriptRecord> = [];
          const claudeHistory = createClaudeHistoryWindow();
          let cwd = Option.none<string>();
          let claudeFields = emptyClaudeFields;
          let historyBytes = prefix?.historyBytes ?? 0;
          let recordBytes = 0;
          let bytesRead = 0;
          const reserve = (bytes: number) => {
            recordBytes += bytes;
            if (historyBytes + recordBytes > MAX_IMPORT_HISTORY_BYTES) {
              throw new TranscriptJsonLimitError({
                message: "Transcript selected history exceeds the 32 MiB memory budget",
              });
            }
          };
          let reader = createTranscriptJsonReader(reserve, selectTranscriptPath);
          let decoder = new TextDecoder();
          let recordStarted = false;
          // local: line numbers for records without an ID.
          const ordinalKey = transcriptOrdinalKey(source, filePath);
          let lineIndex = 0;

          const finishRecord = () => {
            reader.write(decoder.decode());
            const value = reader.finish();
            if (source === "pi" && Option.isNone(cwd)) {
              cwd = Option.fromNullOr(extractCwd(value, source) || null);
            }
            // local: number the record by its line.
            const decoded = Option.map(decodeTranscriptValue(value), (record) => ({
              ...record,
              ordinal: `${ordinalKey}:${lineIndex}`,
            }));
            if (Option.isNone(decoded) && source === "pi") {
              // Pi accepts messages this schema rejects, such as null content; keep their tree links.
              records.push(...Option.toArray(decodePiEntryLinks(value)));
            } else if (Option.isSome(decoded)) {
              if (source !== "pi" && Option.isNone(cwd)) {
                cwd = Option.fromNullOr(extractDecodedCwd(decoded.value));
              }
              if (source === "claudeAgent") {
                claudeFields = foldClaudeFields(claudeFields, decoded.value);
              }
              if (shouldRetainDecodedRecord(source, decoded.value)) {
                if (source === "claudeAgent") {
                  historyBytes += recordBytes - claudeHistory.push(decoded.value, recordBytes);
                } else if (
                  source === "pi" &&
                  decoded.value.type === "message" &&
                  !isPiConversationRecord(decoded.value)
                ) {
                  // Tool output can dwarf the conversation; keep only the tree links.
                  const { message: _message, ...links } = decoded.value;
                  records.push(links);
                } else {
                  records.push(decoded.value);
                  historyBytes += recordBytes;
                }
              }
            }
            recordBytes = 0;
            // local: next line
            lineIndex += 1;
            reader = createTranscriptJsonReader(reserve, selectTranscriptPath);
            decoder = new TextDecoder();
            recordStarted = false;
            return records.length <= MAX_IMPORT_RECORDS;
          };

          while (bytesRead < readBytes) {
            const next = yield* readChunk(
              Math.min(TRANSCRIPT_PREFIX_BYTES, readBytes - bytesRead),
            );
            if (Option.isNone(next)) {
              // A compressed rollout's decompressed length is only known at its end.
              if (readToEnd) break;
              return null;
            }

            bytesRead += next.value.byteLength;
            if (compressed) decompressionBudget.bytesRemaining -= next.value.byteLength;
            const withinBudget = yield* Effect.try({
              try: () => {
                let start = 0;
                while (start < next.value.byteLength) {
                  const newline = next.value.indexOf(10, start);
                  const end = newline === -1 ? next.value.byteLength : newline;
                  recordStarted = true;
                  reader.write(decoder.decode(next.value.subarray(start, end), { stream: true }));
                  if (newline === -1) break;
                  if (!finishRecord()) return false;
                  start = newline + 1;
                }
                return true;
              },
              catch: (cause) => new TranscriptParseError({ filePath, cause }),
            });
            if (!withinBudget) return null;
          }

          // A full rollout that fills the budget is only usable if it ends here.
          if (readToEnd && bytesRead === readBytes && Option.isSome(yield* readChunk(1))) {
            return null;
          }

          if (
            recordStarted &&
            !(yield* Effect.try({
              try: finishRecord,
              catch: (cause) => new TranscriptParseError({ filePath, cause }),
            }))
          )
            return null;
          return sameTranscriptIdentity(expected, transcriptIdentity(filePath, yield* file.stat))
            ? {
                records: source === "claudeAgent" ? claudeHistory.records() : records,
                droppedMessageCount: claudeHistory.droppedMessageCount(),
                cwd,
                claudeFields,
                historyBytes,
              }
            : null;
        }),
      ),
    ),
  ).pipe(
    Effect.catch((cause) =>
      Effect.logWarning("Could not read imported transcript", { filePath, cause }).pipe(
        Effect.as(null),
      ),
    ),
  );
});

const readCodexThreadNames = Effect.fn("AgentSessionScanner.readCodexThreadNames")(function* (
  homePath: string,
) {
  // local: module scope, so the services come from the context.
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const indexPath = path.join(homePath, "session_index.jsonl");
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const file = yield* fileSystem.open(indexPath, { flag: "r" });
      const size = Number((yield* file.stat).size);
      const start = Math.max(0, size - MAX_CODEX_SESSION_INDEX_BYTES - 1);
      yield* file.seek(BigInt(start), "start");
      const bytes = yield* file.readAlloc(size - start);
      const contents = Option.match(bytes, {
        onNone: () => "",
        onSome: (value) => new TextDecoder().decode(value),
      });
      // A tail read starts one byte early so a preceding newline keeps the first complete record.
      return parseCodexThreadNames(
        start > 0 ? contents.slice(contents.indexOf("\n") + 1) : contents,
      );
    }),
  ).pipe(Effect.orElseSucceed((): ReadonlyMap<string, string> => new Map()));
});

// Reads the prefixes a rewound rollout inherits, oldest first. Without all of
// them the rollout is imported on its own, as before.
// local: module scope; the rollout lookup and byte budgets are parameters instead of closure state.
const readCodexHistoryBase = Effect.fn("AgentSessionScanner.readCodexHistoryBase")(function* (
  codexRolloutPath: (rolloutId: string) => string | undefined,
  records: ReadonlyArray<DecodedTranscriptRecord>,
  historyBytes: number,
  budget: { bytesRemaining: number },
  decompressionBudget: { bytesRemaining: number },
) {
  const prefixes: Array<ReadonlyArray<DecodedTranscriptRecord>> = [];
  const visited = new Set<string>();
  for (let base = codexHistoryBase(records); base !== undefined;) {
    const filePath = visited.has(base.thread_id)
      ? undefined
      : codexRolloutPath(base.thread_id);
    if (filePath === undefined) return null;
    const compressed = isCompressedTranscript(filePath);
    if (
      base.end_byte_offset > (compressed ? decompressionBudget.bytesRemaining : budget.bytesRemaining)
    ) {
      return null;
    }
    visited.add(base.thread_id);
    const stats = yield* statOption(filePath);
    if (Option.isNone(stats) || stats.value.type !== "File") return null;
    if (!compressed) budget.bytesRemaining -= base.end_byte_offset;
    const inherited = yield* readTranscript(
      filePath,
      transcriptIdentity(filePath, stats.value),
      "codex",
      decompressionBudget,
      { endByteOffset: base.end_byte_offset, historyBytes },
    );
    if (inherited === null) return null;
    historyBytes = inherited.historyBytes;
    // The rollout's own session_meta names the thread; inherited ones may name a fork parent.
    prefixes.unshift(inherited.records.filter((record) => record.type !== "session_meta"));
    base = codexHistoryBase(inherited.records);
  }
  return prefixes.flat();
});

// local: the item ID that `read` looks up: Claude Code's uuid, Pi's entry id, Codex's payload id, else the line.
function recordItemId(record: DecodedTranscriptRecord): string {
  return record.uuid ?? record.id ?? record.payload?.id ?? record.ordinal ?? "";
}

// local: a Codex line names its rollout, since a rewound thread spans several files.
function transcriptOrdinalKey(source: AgentSessionSource, filePath: string): string {
  if (source !== "codex") return "line";
  const match = CODEX_ROLLOUT_ID_PATTERN.exec(filePath);
  return match?.[2] ?? match?.[1] ?? "line";
}

// local: exports for the local code.
export {
  CODEX_ROLLOUT_ID_PATTERN,
  CODEX_TITLE_PREAMBLE,
  COMPRESSED_TRANSCRIPT_SUFFIX,
  MAX_IMPORTED_TRANSCRIPT_BYTES,
  MAX_IMPORT_BYTES,
  claudeVisibleText,
  codexHistoryBase,
  decodeTranscriptValue,
  extractCwd,
  extractText,
  isCompressedTranscript,
  isHiddenClaudeRecord,
  isPiConversationRecord,
  parseAgentSessionRecords,
  readCodexHistoryBase,
  readCodexThreadNames,
  readTranscript,
  recordItemId,
  selectTranscriptPath,
  statOption,
  transcriptChunkReader,
  transcriptIdentity,
  transcriptOrdinalKey,
  type DecodedTranscriptRecord,
};
