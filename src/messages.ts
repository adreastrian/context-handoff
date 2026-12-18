import type { OrchestrationV2HistoricalMessage } from "./upstream/handoffBudget.ts";
import { CODEX_TITLE_PREAMBLE, type AgentSessionThread } from "./upstream/sessionScanner.ts";

// Codex opens the first request with injected AGENTS.md and environment blocks; the handoff spends its budget on the request.
export const stripCodexPreamble = (text: string) => text.replace(CODEX_TITLE_PREAMBLE, "").trim();

export interface HistoryThread {
  readonly source: AgentSessionThread["source"] | "opencode";
  readonly messages: ReadonlyArray<Pick<AgentSessionThread["messages"][number], "role" | "itemId" | "text">>;
  readonly omittedMessageCount: number;
}

export function historicalMessages(
  ref: string,
  thread: HistoryThread,
): Array<OrchestrationV2HistoricalMessage> {
  return thread.messages.flatMap((message) => {
    const text =
      thread.source === "codex" && message.role === "user" ? stripCodexPreamble(message.text) : message.text;
    return text === ""
      ? []
      : [
          {
            role: message.role,
            text,
            threadId: ref,
            itemId: message.itemId,
            status: "completed",
            kind: message.role === "user" ? "user_message" : "assistant_message",
          },
        ];
  });
}
