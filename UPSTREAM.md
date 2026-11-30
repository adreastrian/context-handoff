# Upstream

This repo ports part of [T3 Code](https://github.com/pingdotgg/t3code). Ported code lives in `src/upstream/` and in the ported tests. It differs from upstream only where a `// local:` comment marks the change, so a sync can tell a deliberate change from drift.

Pinned commit: `af4208eb0a`.

## Symbol map

Paths are relative to the t3code repository root. Line numbers are at the pinned commit.

### `src/upstream/sessionScanner.ts`

From `apps/server/src/project/AgentSessionScanner.ts`:

| Lines | Symbols |
| --- | --- |
| 56-65 | `TRANSCRIPT_PREFIX_BYTES`, `TranscriptParseError` |
| 77 | `MAX_CODEX_SESSION_INDEX_BYTES` |
| 88-94 | Import limits: `MAX_IMPORTED_TRANSCRIPT_BYTES`, `MAX_IMPORTED_MESSAGES`, `MAX_IMPORT_HISTORY_BYTES`, `MAX_IMPORT_BYTES`, `MAX_IMPORT_TRANSCRIPTS`, `MAX_IMPORT_RECORDS` |
| 111-161 | `TranscriptContentBlock`, `TranscriptMessage`, `CodexTurnMetadata`, `TranscriptRecord` |
| 164-173 | `CodexSessionIndexEntry`, `decodeTranscriptRecord`, `decodeTranscriptValue`, `decodePiEntryLinks` |
| 185 | `selectTranscriptPath` |
| 192-201 | `decodeCodexTurnMetadata`, `decodeCodexHistoryBase`, `CODEX_ROLLOUT_ID_PATTERN`, `COMPRESSED_TRANSCRIPT_SUFFIX`, `isCompressedTranscript` |
| 204-234 | `decodeCodexSessionIndexEntry`, `DecodedTranscriptRecord`, `AgentSessionTranscriptMetadata`, `AgentSessionThreadMessage`, `AgentSessionThread` |
| 317-871 | Text extraction, Claude UI-noise filters, `CODEX_TITLE_PREAMBLE`, `parseCodexThreadNames`, `codexHistoryBase`, titles, `activePiBranch`, `parseAgentSessionTranscript`, `parseAgentSessionRecords`, `shouldRetainDecodedRecord`, `createClaudeHistoryWindow`. Selective: the settings decoders and `selectCwdPath` in this range stay behind |
| 890-961 | `extractCwd`, `transcriptIdentity`, `sameTranscriptIdentity` |
| 1018-1046 | `statOption`, `transcriptChunkReader` |
| 1396-1545 | `readTranscript` |
| 1547-1568 | `readCodexThreadNames` |
| 2312-2350 | `readCodexHistoryBase` |

Local copies replace these `@t3tools` imports:

| Symbol | Upstream source |
| --- | --- |
| `ProviderInstanceId` | `packages/contracts/src/providerInstance.ts` line 22. The local brand is on `Schema.String`, not the upstream slug schema |
| `AgentSessionSource` | `packages/contracts/src/agentSessions.ts` lines 5-6, as a plain union type |
| `splitsSurrogatePair` | `packages/shared/src/assistantCitations.ts` line 214 |
| `TranscriptIdentity` | The file-identity fields of `AgentSessionImportSource` in `packages/contracts/src/agentSessions.ts` |

### `src/upstream/sessionJson.ts`

All of `apps/server/src/project/AgentSessionJson.ts` (lines 1-202), unchanged.

### `src/upstream/handoffBudget.ts`

From `packages/provider-core/src/server/handoffBudget.ts`, lines 15-16, 99-106, and 179-300: `DEFAULT_HANDOFF_TOKEN_CAP`, `HANDOFF_BYTE_CAP`, `estimateTextTokens`, `handoffByteCap`, `renderHistoricalMessage`, `historyResponseItems`, `renderHistory`, `historyCost`, `selectHistory`, and `handoffCoverage`. A local type replaces `OrchestrationV2HistoricalMessage` from `@t3tools/contracts`.

### `src/upstream/paths.ts`

- `expandHomePath` from `packages/provider-core/src/server/pathExpansion.ts`, lines 2-12.
- `piHome` and `resolvePiSessionsDir` from `packages/provider-pi/src/server/usage.ts`, lines 3 and 165-187.

### Tests

- `test/handoffBudget.test.ts`: the pure `selectHistory` cases from `apps/server/src/orchestration-v2/ContextHandoffBudget.test.ts`, lines 57-74 and 169-267. The cases that need `deliverContextHandoffs` stay behind.
- `test/sessionScanner.test.ts`: the `parseAgentSessionTranscript` cases from `apps/server/src/project/AgentSessionScanner.test.ts`, lines 216-241 and 3650-4584.
- `test/itemIds.test.ts` is local. It covers the item IDs that the local scanner edit adds.

### Local code informed by upstream

These local files have no upstream copy, but they follow upstream behaviour. Check these sources during a sync.

| Local file | Upstream source |
| --- | --- |
| `src/discover.ts` | Scanner discovery in `AgentSessionScanner.ts`, lines 1709-1790 (Codex rollouts and subagent exclusion) and 2290-2312 (the rollout-path map for `history_base`) |
| `src/handoff.ts` | `apps/server/src/orchestration-v2/ContextHandoffService.ts`, lines 551-570 |
| `src/launch.ts` | `withInlineContext` in `apps/server/src/orchestration-v2/ContextHandoffDelivery.ts`, lines 25-26 |
| `src/read.ts` | Item text slicing in `apps/server/src/mcp/OrchestratorMcpService.ts`, lines 1318-1320 |

## Local edits

Each edit has a `// local:` comment at the changed line.

### `src/upstream/sessionScanner.ts`

- `TranscriptRecord` gains the Claude Code `uuid` field.
- `DecodedTranscriptRecord` gains `ordinal`, the record's line in its file.
- `AgentSessionThreadMessage` gains `itemId`. The four `retainMessage` calls in `parseAgentSessionRecords` set it with `recordItemId`.
- `parseAgentSessionTranscript` numbers records `line:<n>`.
- `readTranscript` numbers records `line:<n>` for Claude Code and Pi, and `<rolloutId>:<n>` for Codex. `n` counts every line from 0, blank lines included.
- `statOption`, `transcriptChunkReader`, `readTranscript`, and `readCodexThreadNames` move from the scanner service to module scope. They take `FileSystem` and `Path` from the Effect context.
- `readCodexHistoryBase` moves to module scope. The rollout lookup and both byte budgets become parameters instead of closure state.
- `recordItemId` and `transcriptOrdinalKey` are new.
- An export block at the end exports the symbols that the local code uses.

### `src/upstream/handoffBudget.ts`

- `renderHistoricalMessage` drops `run=` and `provider-thread=` from the header line. `thread=` carries the session reference that `read` takes.
- `handoffCoverage` takes no run ordinals, because CLI sessions have no T3 Code runs. Its recovery line names `context-handoff read` instead of the `t3_thread_read` tool.

### Tests

- `test/handoffBudget.test.ts` builds messages with plain string IDs and no run or provider thread. Two cases call `handoffCoverage` without run ordinals.
- `test/sessionScanner.test.ts` imports the ported scanner and the local `ProviderInstanceId`.

## Parts left out

| Part | Reason |
| --- | --- |
| The `AgentSessionScanner` service, candidate and metadata budgets, and the import RPC | They serve T3 Code's session import UI |
| Provider-instance settings decoders and `selectCwdPath` | The CLI reads each CLI's default folders and environment variables |
| Git, worktree, and project discovery, and the Codex `state_5.sqlite` project index | They serve T3 Code's project list. The CLI matches a session by the `cwd` it records |
| `decodeImportedTranscriptPayload` | It decodes T3 Code's import payload |
| `historicalMessage` | It takes T3 Code turn items. `src/messages.ts` converts scanner messages instead |
| Codex native injection, delivery state, live context-window budgeting, slash-command deferral, fork deltas, merge-back, and side chats | They depend on T3 Code threads, runs, and provider sessions |
| `makeLegacyImportSummary` | `selectHistory` already selects the same content |

## Dependency patches

T3 Code patches three of the dependencies this repo pins. None of the patches touches code this repo runs, so none is applied here.

- `effect@4.1.6` changes the MCP schema, server, and protocol modules under `dist/ai`.
- `@effect/vitest@4.1.6` adapts the package for `vite-plus`.
- `@effect/platform-node-shared@4.1.6` changes the child-process spawner.

## Sync prompt

> Diff t3code from `<sha>` to `main` on the upstream ranges in `UPSTREAM.md`. Port changes into `src/upstream/` and keep each `// local:` edit. Port new tests for those ranges. Check the "informed by" sources for changes in behaviour that the local code should follow. Skip the parts that `UPSTREAM.md` lists as left out. Run the tests, then update the pinned commit, the line ranges, and the dependency versions.
