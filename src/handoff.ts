import type { LoadedSession } from "./discover.ts";
import { historicalMessages } from "./messages.ts";
import {
  DEFAULT_HANDOFF_TOKEN_CAP,
  handoffByteCap,
  handoffCoverage,
  renderHistory,
  selectHistory,
} from "./upstream/handoffBudget.ts";

const MIN_HANDOFF_TOKENS = 1_024;

// The byte cap already stops at the default, so a larger value cannot grow the budget.
export const handoffBudget = (tokens: number | undefined) =>
  handoffByteCap(Math.max(MIN_HANDOFF_TOKENS, Math.min(tokens ?? DEFAULT_HANDOFF_TOKEN_CAP, DEFAULT_HANDOFF_TOKEN_CAP)));

export function buildHandoff(session: LoadedSession, tokens?: number) {
  const ref = session.file.ref;
  const messages = historicalMessages(ref, session.thread);
  const selected = selectHistory({
    messages,
    coverage: handoffCoverage({ threadId: ref, items: messages.map((message) => ({ id: message.itemId })) }),
    omittedItems: session.thread.omittedMessageCount,
    budget: handoffBudget(tokens),
  });
  const text = renderHistory(selected.messages, selected.context);
  return {
    ref,
    source: session.file.source,
    file: session.file.filePath,
    cwd: session.cwd,
    title: session.title,
    selected: selected.messages.length,
    omitted: selected.omittedItems,
    omittedItemIds: selected.omittedItemIds,
    bytes: Buffer.byteLength(text),
    text,
  };
}
