import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { windowDays } from "../src/event-match-window/window-days.js";
import type { EventMatchWindow } from "../src/generated/prisma/enums.js";

// The first and the last day of the window, as the times at which they start and end in India.
const between = (firstDay: string, lastDay: string) => ({
  from: new Date(`${firstDay}T00:00:00.000+05:30`),
  before: new Date(new Date(`${lastDay}T23:59:59.999+05:30`).getTime() + 1),
});

const assertDays = (cases: ReadonlyArray<readonly [string, EventMatchWindow, string, string]>) => {
  for (const [callAt, window, firstDay, lastDay] of cases) {
    assert.deepEqual(windowDays(new Date(callAt), window), between(firstDay, lastDay), `${callAt} ${window}`);
  }
};

describe("windowDays", () => {
  for (const time of ["00:30", "23:30"]) {
    it(`counts whole days in India, before and after a call at ${time}`, () => {
      const callAt = `2027-03-15T${time}:00+05:30`;

      assertDays([
        [callAt, "ONE_WEEK", "2027-03-08", "2027-03-22"],
        [callAt, "TWO_WEEKS", "2027-03-01", "2027-03-29"],
        [callAt, "ONE_MONTH", "2027-02-15", "2027-04-15"],
        [callAt, "THREE_MONTHS", "2026-12-15", "2027-06-15"],
        [callAt, "SIX_MONTHS", "2026-09-15", "2027-09-15"],
        [callAt, "ONE_YEAR", "2026-03-15", "2028-03-15"],
      ]);
    });
  }

  it("takes the month's last day when the month is too short", () => {
    assertDays([
      ["2027-05-31T12:00:00+05:30", "ONE_MONTH", "2027-04-30", "2027-06-30"],
      ["2027-05-31T12:00:00+05:30", "THREE_MONTHS", "2027-02-28", "2027-08-31"],
      ["2028-05-31T12:00:00+05:30", "THREE_MONTHS", "2028-02-29", "2028-08-31"],
      ["2027-05-31T12:00:00+05:30", "SIX_MONTHS", "2026-11-30", "2027-11-30"],
    ]);
  });

  it("counts from 29 February", () => {
    assertDays([
      ["2028-02-29T12:00:00+05:30", "ONE_WEEK", "2028-02-22", "2028-03-07"],
      ["2028-02-29T12:00:00+05:30", "ONE_MONTH", "2028-01-29", "2028-03-29"],
      ["2028-02-29T12:00:00+05:30", "ONE_YEAR", "2027-02-28", "2029-02-28"],
    ]);
  });
});
