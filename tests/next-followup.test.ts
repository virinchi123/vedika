import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { getNextFollowup, suggestDueDate } from "../src/followup/next-followup.js";

const createdAt = new Date("2026-12-27T10:00:00.000Z");
const today = "2026-12-27";

describe("suggestDueDate", () => {
  it("gives the day after creation, then two clear days after the previous follow-up", () => {
    const first = suggestDueDate({ createdAt, previousDueDate: null, today });
    const second = suggestDueDate({ createdAt, previousDueDate: first, today });

    assert.deepEqual([first, second], ["2026-12-28", "2026-12-31"]);
    assert.equal(suggestDueDate({ createdAt, previousDueDate: second, today }), "2027-01-03");
  });

  it("counts from the day in India on which the event was created", () => {
    for (const [time, expected] of [
      ["2026-12-26T18:29:59.999Z", "2026-12-27"],
      // 00:30 on 27 December in India.
      ["2026-12-26T19:00:00.000Z", "2026-12-28"],
      ["2026-12-27T18:29:59.999Z", "2026-12-28"],
    ] as const) {
      assert.equal(
        suggestDueDate({ createdAt: new Date(time), previousDueDate: null, today: "2026-12-26" }),
        expected,
        time,
      );
    }
  });

  it("gives today instead of a day in the past", () => {
    for (const [previousDueDate, day, expected] of [
      [null, "2026-12-28", "2026-12-28"],
      [null, "2026-12-29", "2026-12-29"],
      ["2026-12-28", "2026-12-31", "2026-12-31"],
      ["2026-12-28", "2027-01-01", "2027-01-01"],
    ] as const) {
      assert.equal(suggestDueDate({ createdAt, previousDueDate, today: day }), expected);
    }
  });
});

describe("getNextFollowup", () => {
  const followup = (id: string, day: string, number: number | null, isDone = false) => ({
    id,
    number,
    dueDate: new Date(`${day}T00:00:00.000Z`),
    completedAt: isDone ? createdAt : null,
  });

  it("suggests the first one while the event has none", () => {
    assert.deepEqual(getNextFollowup({ createdAt, followups: [] }, today), {
      id: null,
      number: 1,
      dueDate: "2026-12-28",
      ruleDate: "2026-12-28",
      ruleDays: 1,
      isSuggested: true,
    });
  });

  it("suggests one that counts from the last one that was done", () => {
    const followups = [followup("second", "2026-12-29", 2, true), followup("first", "2026-12-30", 1, true)];

    assert.deepEqual(getNextFollowup({ createdAt, followups }, today), {
      id: null,
      number: 3,
      dueDate: "2027-01-01",
      ruleDate: "2027-01-01",
      ruleDays: 3,
      isSuggested: true,
    });
  });

  it("is the first open one, even when it is overdue, and counts one without a number as number 1", () => {
    const followups = [followup("old", "2026-12-01", null), followup("later", "2026-12-30", null)];

    assert.deepEqual(getNextFollowup({ createdAt, followups }, today), {
      id: "old",
      number: 1,
      dueDate: "2026-12-01",
      ruleDate: "2026-12-28",
      ruleDays: 1,
      isSuggested: false,
    });
  });

  it("says which day the rule gives and how it counts to it, also when that has passed or another one was chosen", () => {
    const done = followup("done", "2026-12-28", 1, true);
    const later = "2027-01-10";

    for (const [followups, dueDate, ruleDate, ruleDays] of [
      [[], later, "2026-12-28", 1],
      [[done], later, "2026-12-31", 3],
      [[done, followup("open", "2027-01-05", 2)], "2027-01-05", "2026-12-31", 3],
    ] as const) {
      const next = getNextFollowup({ createdAt, followups: [...followups] }, later);

      assert.deepEqual([next.dueDate, next.ruleDate, next.ruleDays], [dueDate, ruleDate, ruleDays]);
    }
  });

  it("comes after the done ones, whatever number the open one has", () => {
    for (const number of [null, 1, 2]) {
      const followups = [followup("done", "2026-12-28", 1, true), followup("open", "2026-12-31", number)];

      assert.equal(getNextFollowup({ createdAt, followups }, today).number, 2, String(number));
    }
  });
});
