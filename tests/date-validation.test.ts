import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { HttpError } from "../src/auth/http-error.js";
import {
  parseDateOnly,
  parseDay,
  parseDayRange,
  parseOptionalDateTime,
  parseOptionalDayRange,
  parseRequiredDateTime,
} from "../src/lib/date-validation.js";

const assertRefused = (parse: () => unknown, message: string): void =>
  assert.throws(parse, (error) => {
    assert.ok(error instanceof HttpError);
    assert.deepEqual([error.statusCode, error.message], [400, message]);
    return true;
  });

describe("parseDay", () => {
  it("takes a day that exists", () => {
    for (const day of ["2026-04-20", "2028-02-29", "0100-01-01", "9999-12-31"]) {
      assert.equal(parseDay(day, "day"), day);
    }
  });

  it("refuses anything else", () => {
    for (const value of [
      "2026-02-29",
      "2026-04-31",
      "2026-13-01",
      "2026-00-10",
      "0000-01-01",
      "0099-12-31",
      "2026-4-20",
      "2026/04/20",
      "2026-04-20T00:00:00Z",
      " 2026-04-20",
      "2026-04-20\n",
    ]) {
      assertRefused(() => parseDay(value, "day"), "day must be a valid date in YYYY-MM-DD format.");
    }

    assertRefused(() => parseDay(undefined, "day"), "day must be a string.");
    assertRefused(() => parseDay(20260420, "day"), "day must be a string.");
    assertRefused(() => parseDay(" ", "day"), "day is required.");
  });
});

it("parseDateOnly gives the day as midnight in UTC", () => {
  assert.deepEqual(parseDateOnly("2026-04-20", "date"), new Date("2026-04-20T00:00:00.000Z"));
});

describe("a range of days", () => {
  const range = {
    from: new Date("2026-04-20T00:00:00.000+05:30"),
    before: new Date("2026-04-22T00:00:00.000+05:30"),
  };

  it("has whole days in India, with the last one", () => {
    const query = { fromDate: "2026-04-20", toDate: "2026-04-21" };

    assert.deepEqual(parseDayRange(query), range);
    assert.deepEqual(parseOptionalDayRange(query), range);
  });

  it("can be open when its days are optional", () => {
    assert.deepEqual(parseOptionalDayRange({ fromDate: "2026-04-20" }), { ...range, before: null });
    assert.deepEqual(parseOptionalDayRange({ toDate: "2026-04-21" }), { ...range, from: null });
    assert.deepEqual(parseOptionalDayRange({}), { from: null, before: null });
    assertRefused(() => parseDayRange({ fromDate: "2026-04-20" }), "toDate must be a string.");
  });

  it("isn't reversed", () => {
    for (const parse of [parseDayRange, parseOptionalDayRange]) {
      assertRefused(
        () => parse({ fromDate: "2026-04-21", toDate: "2026-04-20" }),
        "fromDate must be less than or equal to toDate.",
      );
    }
  });
});

describe("a date with a time", () => {
  const time = new Date("2026-04-20T10:00:00.000Z");
  const invalid = "at must be a valid ISO-8601 datetime string.";

  it("is read with the spaces around it left out", () => {
    for (const parse of [parseRequiredDateTime, parseOptionalDateTime]) {
      assert.deepEqual(parse(" 2026-04-20T15:30:00+05:30 ", "at"), time);
      assertRefused(() => parse("tomorrow", "at"), invalid);
    }
  });

  it("can be left out only where it is optional", () => {
    for (const value of [undefined, null, " "]) {
      assert.equal(parseOptionalDateTime(value, "at"), null);
    }

    assertRefused(() => parseOptionalDateTime(5, "at"), invalid);
    assertRefused(() => parseRequiredDateTime(undefined, "at"), "at must be a string.");
    assertRefused(() => parseRequiredDateTime(" ", "at"), "at is required.");
  });
});
