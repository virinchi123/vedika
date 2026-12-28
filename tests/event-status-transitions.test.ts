import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { newEventStatusType, nextStatusTypes } from "../src/event-status/event-status-transitions.js";

describe("event status transitions", () => {
  it("start in Pursuit", () => {
    assert.equal(newEventStatusType, "PURSUIT");
  });

  for (const [from, to, isAllowed] of [
    ["PURSUIT", "PURSUIT", false],
    ["PURSUIT", "CONFIRMED", true],
    ["PURSUIT", "CLOSED", false],
    ["PURSUIT", "CANCELLED", false],
    ["PURSUIT", "CLOSED_LOST", true],
    ["CONFIRMED", "PURSUIT", false],
    ["CONFIRMED", "CONFIRMED", false],
    ["CONFIRMED", "CLOSED", true],
    ["CONFIRMED", "CANCELLED", true],
    ["CONFIRMED", "CLOSED_LOST", false],
    ["CLOSED", "PURSUIT", false],
    ["CLOSED", "CONFIRMED", false],
    ["CLOSED", "CLOSED", false],
    ["CLOSED", "CANCELLED", false],
    ["CLOSED", "CLOSED_LOST", false],
    ["CANCELLED", "PURSUIT", false],
    ["CANCELLED", "CONFIRMED", true],
    ["CANCELLED", "CLOSED", false],
    ["CANCELLED", "CANCELLED", false],
    ["CANCELLED", "CLOSED_LOST", false],
    ["CLOSED_LOST", "PURSUIT", true],
    ["CLOSED_LOST", "CONFIRMED", false],
    ["CLOSED_LOST", "CLOSED", false],
    ["CLOSED_LOST", "CANCELLED", false],
    ["CLOSED_LOST", "CLOSED_LOST", false],
  ] as const) {
    it(`${isAllowed ? "allow" : "refuse"} ${from} to ${to}`, () => {
      assert.equal(nextStatusTypes[from].includes(to), isAllowed);
    });
  }
});
