import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { nameScore } from "../src/event-booking/name-match.js";

const assertScores = (cases: ReadonlyArray<readonly [string, string, number | null]>) => {
  for (const [query, name, score] of cases) {
    assert.equal(nameScore(query, name), score, `${query} in ${name}`);
  }
};

describe("nameScore", () => {
  it("finds a whole name, in any case and with any spaces and signs", () => {
    assertScores([
      ["Priya Sharma", "Priya Sharma", 0],
      ["  PRIYA   sharma ", "Priya Sharma", 0],
      ["priya-sharma", "Priya Sharma", 0],
      ["Jose", "José", 0],
    ]);
  });

  it("finds one of the names, and the names in another order", () => {
    assertScores([
      ["sharma", "Priya Sharma", 0],
      ["sharma priya", "Priya Sharma", 0],
    ]);
  });

  it("finds the first letters, also a single one", () => {
    assertScores([
      ["pri", "Priya Sharma", 1],
      ["s", "Priya Sharma", 1],
      ["pri shar", "Priya Sharma", 2],
    ]);
  });

  it("finds letters from the middle, from three on", () => {
    assertScores([
      ["arma", "Priya Sharma", 2],
      ["arm", "Priya Sharma", 2],
      ["rm", "Priya Sharma", null],
      ["a s", "Priya Sharma", null],
    ]);
  });

  it("counts other spellings of the same sound as equal", () => {
    assertScores([
      ["laxmi", "Lakshmi", 0],
      ["lakshmi", "Laxmi", 0],
      ["sita", "Seetha", 0],
      ["vishwanath", "Viswanadh", 3],
      ["pooja", "Puja", 0],
      ["fani", "Phani", 0],
      ["zansi", "Jhansi", 3],
      ["bharati", "Barathi", 0],
      ["reddi", "Reddy", 0],
      ["sriya", "Shriyaa", 0],
    ]);
  });

  it("finds a name that is written with or without a space", () => {
    assertScores([
      ["sivakumar", "Siva Kumar", 2],
      ["siva kumar", "Sivakumar", 3],
      ["rammohan", "Ram Mohan", 2],
      ["ram mohan", "Rammohan", 3],
    ]);
  });

  it("finds initials that are written with or without a space", () => {
    assertScores([
      ["kv", "K V Rao", 2],
      ["k v", "KV Rao", 4],
      ["ms", "M. S. Reddy", 2],
      ["ms", "Ravi M. S. Reddy", 2],
      ["k h", "KH Rao", 4],
    ]);
  });

  it("finds fewer than three letters only where a word begins", () => {
    assertScores([
      ["ri", "Priya Sharma", null],
      ["as", "Priya Sharma", null],
      ["vr", "KV Rao", null],
      // "kh" sounds like "k", but these are two initials.
      ["k h", "Kumar", null],
    ]);
  });

  it("finds a name with one fault, from four letters on", () => {
    assertScores([
      ["ramosh", "Ramesh", 3],
      ["rmesh", "Ramesh", 3],
      ["rampesh", "Ramesh", 3],
      ["rmaesh", "Ramesh", 3],
      ["raju", "Ravu", 3],
      ["kirsan", "Krishna", null],
    ]);
  });

  it("finds a name with two faults, from eight letters on", () => {
    assertScores([
      ["vemkatesvra", "Venkateswar", 3],
      ["vemkatasvra", "Venkateswar", null],
    ]);
  });

  it("finds a misspelt beginning", () => {
    assertScores([["venkt", "Venkatesh", 3]]);
  });

  it("finds nothing for three letters with a fault", () => {
    assertScores([
      ["ram", "Raj", null],
      ["rma", "Ram", null],
    ]);
  });

  it("finds a name only when each word of the query is in it", () => {
    assertScores([["priya reddy", "Priya Sharma", null]]);
  });

  it("finds a name in Telugu script", () => {
    assertScores([
      ["లక్ష్మి", "లక్ష్మి దేవి", 0],
      ["లక్ష్", "లక్ష్మి దేవి", 1],
      ["దేవి లక్ష్మి", "లక్ష్మి దేవి", 0],
      ["రమేష్", "లక్ష్మి దేవి", null],
    ]);
  });

  it("finds nothing without a letter or digit, on either side", () => {
    assertScores([
      ["", "Priya Sharma", null],
      ["---", "Priya Sharma", null],
      ["---", "---", null],
      ["\u{1F600}", "Priya \u{1F600}", null],
      // A heart, followed by a mark that makes it red.
      ["\u2764\uFE0F", "Priya \u2764\uFE0F", null],
      ["priya", "---", null],
    ]);
  });

  it("gives better matches a lower score", () => {
    const names = ["Ramesh", "Ram", "Sitaram", "Ramu Rao"];
    const scoreOf = (name: string) => nameScore("ram", name) ?? Number.NaN;

    assert.deepEqual(
      names.sort((left, right) => scoreOf(left) - scoreOf(right)),
      ["Ram", "Ramesh", "Ramu Rao", "Sitaram"],
    );
    assertScores([
      ["ramesh", "Rames", 0],
      ["ramesh", "Ramesan", 1],
      ["ramesh", "Sriramesh", 2],
      ["ramesh", "Ramosh", 3],
    ]);
  });
});
