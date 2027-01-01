import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { eventTypeColors, fillColors, nextColor } from "../src/event-type/event-type.colors.js";
import type { EventTypeColor } from "../src/generated/prisma/enums.js";

const createType = (id: string, second: number, color: EventTypeColor | null = null) => ({
  id,
  createdAt: new Date(Date.UTC(2026, 3, 12, 10, 0, second)),
  color,
});

const readColors = (types: { id: string; color: EventTypeColor }[]) =>
  Object.fromEntries(types.map(({ id, color }) => [id, color]));

describe("the colours of event types", () => {
  // The order decides which colour a type without a stored one is shown with, so a new colour goes at the end.
  it("have a fixed order", () => {
    assert.deepEqual(eventTypeColors, [
      "PINK",
      "DARK_TEAL",
      "LIGHT_BLUE",
      "DARK_RED",
      "OLIVE",
      "STEEL_BLUE",
      "ROYAL_BLUE",
      "DARK_PURPLE",
      "MAUVE",
      "GREEN",
      "ORANGE",
      "VIOLET",
    ]);
  });
});

describe("nextColor", () => {
  for (const [title, used, expected] of [
    ["is the first colour when none is used", [], "PINK"],
    ["is the first unused colour", ["PINK", "DARK_TEAL"], "LIGHT_BLUE"],
    ["fills a gap", ["PINK", "LIGHT_BLUE"], "DARK_TEAL"],
    ["is the first of the least used colours when all are used", [...eventTypeColors, "PINK"], "DARK_TEAL"],
  ] as Array<[title: string, used: EventTypeColor[], expected: EventTypeColor]>) {
    it(title, () => {
      assert.equal(nextColor(used), expected);
    });
  }
});

describe("fillColors", () => {
  it("keeps the stored colours, and gives the others those that are free, oldest first", () => {
    const types = [
      createType("newest", 4),
      createType("stored", 3, "PINK"),
      createType("oldest", 1),
      createType("same colour", 2, "PINK"),
      createType("also stored", 5, "LIGHT_BLUE"),
    ];

    assert.deepEqual(fillColors(types), [
      { ...types[0], color: "DARK_RED" },
      types[1],
      { ...types[2], color: "DARK_TEAL" },
      types[3],
      types[4],
    ]);
  });

  it("gives the same colours whatever the order of the types, by id when they are of the same age", () => {
    const types = [createType("b", 1), createType("a", 1), createType("c", 0), createType("d", 2, "DARK_TEAL")];
    const expected = { c: "PINK", a: "LIGHT_BLUE", b: "DARK_RED", d: "DARK_TEAL" };

    assert.deepEqual(readColors(fillColors(types)), expected);
    assert.deepEqual(readColors(fillColors([...types].reverse())), expected);
  });

  it("starts again after the last colour", () => {
    const types = Array.from({ length: 13 }, (_, index) => createType(`type-${index}`, index));

    assert.deepEqual(
      fillColors(types).map(({ color }) => color),
      [...eventTypeColors, "PINK"],
    );
  });
});
