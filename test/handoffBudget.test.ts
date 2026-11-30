// Ported from t3code: apps/server/src/orchestration-v2/ContextHandoffBudget.test.ts (57-74, 169-267) at af4208eb0a
import { assert, describe, it } from "@effect/vitest";

import {
  handoffCoverage,
  historyCost,
  selectHistory,
  type OrchestrationV2HistoricalMessage,
} from "../src/upstream/handoffBudget.ts";

// local: plain strings replace the @t3tools/contracts ID brands, and messages carry no run or provider thread.
const threadId = "claude:source";
const message = (
  id: string,
  role: "user" | "assistant",
  text: string,
): OrchestrationV2HistoricalMessage => ({
  itemId: id,
  role,
  text,
  threadId,
  status: "interrupted",
  kind: role === "user" ? "user_message" : "assistant_message",
});
const messages = [
  message("item:one", "user", "Preserve every line.\n\n  And this indentation.\n"),
  message("item:two", "assistant", "Partial work: 日本語 🧪 مرحبا\n" + "x".repeat(600)),
];

describe("selectHistory", () => {
  it("omits oversized multilingual items whole, preserves original constraints and recent work", () => {
    const candidates = [
      messages[0]!,
      message("huge", "assistant", "界🧪".repeat(20_000)),
      message("old", "assistant", "a".repeat(4_000)),
      messages[1]!,
    ];
    const selected = selectHistory({
      messages: candidates,
      coverage: "thread:handoff runs 1-4",
      budget: 3_000,
    });
    assert.deepEqual(selected.messages, messages);
    assert.equal(selected.omittedItems, 2);
    assert.isAtMost(historyCost(selected.messages, selected.context), 3_000);
  });

  it("points history recovery at the omitted items instead of a read from the thread's start", () => {
    const omitted = message("item:omitted", "assistant", "o".repeat(4_000));
    const selected = selectHistory({
      messages: [
        messages[0]!,
        omitted,
        ...Array.from({ length: 3 }, (_, i) => message(`item:recent-${i}`, "assistant", "recent")),
      ],
      // local: handoffCoverage takes no run ordinals.
      coverage: handoffCoverage({ threadId, items: [] }),
      budget: 3_000,
    });
    assert.deepEqual(selected.omittedItemIds, [omitted.itemId]);
    assert.include(selected.context, omitted.itemId);
  });

  it("uses singular wording for one selected, omitted or unlisted item", () => {
    const hello = message("item", "user", "Hello");
    const selected = selectHistory({
      messages: [hello],
      coverage: "Provider context handoff",
      omittedItems: 1,
      omittedItemIds: ["prior"],
      budget: 8_192,
    });
    assert.include(
      selected.context,
      "Selected 1 intact item; omitted 1 item. Omitted item IDs, newest last: prior.",
    );
    const unlisted = selectHistory({
      messages: [hello],
      coverage: "Provider context handoff",
      omittedItems: 21,
      omittedItemIds: Array.from({ length: 21 }, (_, index) => `prior-${index}`),
      budget: 8_192,
    });
    assert.include(unlisted.context, " 1 older omitted item is not listed.");
  });

  it("reserves plural wording so a lone selected item still fits the budget", () => {
    // local: handoffCoverage takes no run ordinals.
    const coverage = handoffCoverage({
      threadId: "thread",
      items: [],
    });
    for (let idLength = 100; idLength <= 130; idLength++) {
      const lone = message(`turn-item:message:${"i".repeat(idLength)}`, "user", "Hello");
      for (let budget = 1_250; budget <= 1_400; budget++) {
        const selected = selectHistory({ messages: [lone], coverage, budget });
        if (selected.messages.length > 0)
          assert.isAtMost(historyCost(selected.messages, selected.context), budget);
      }
    }
  });

  it("counts JSON escaping and UTF-8 bytes across many messages", () => {
    const candidates = Array.from({ length: 500 }, (_, i) =>
      message(`item:${i}`, i % 2 ? "assistant" : "user", '\u0000\\"🧪界'.repeat(15)),
    );
    for (const budget of [1_024, 4_000, 16_000]) {
      const selected = selectHistory({
        messages: candidates,
        coverage: "Retrieve omitted history",
        budget,
      });
      assert.isAtMost(historyCost(selected.messages, selected.context), budget);
      assert.isAbove(selected.omittedItems, 0);
    }
  });

  it("fits the final envelope at intermediate selected/omitted digit boundaries", () => {
    const candidates = Array.from({ length: 20 }, (_, index) =>
      message(`boundary:${index}`, "user", "Short request"),
    );
    for (let budget = 4_000; budget <= 9_000; budget++) {
      const selected = selectHistory({
        messages: candidates,
        coverage: "Recover history",
        omittedItems: 90,
        budget,
      });
      assert.isAtMost(historyCost(selected.messages, selected.context), budget);
    }
  });
});
