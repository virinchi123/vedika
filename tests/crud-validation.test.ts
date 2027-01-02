import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { parseChoice } from "../src/lib/crud-validation.js";

describe("parseChoice", () => {
  const sizes = ["SMALL", "LARGE"] as const;

  it("returns the value when it is in the list", () => {
    for (const size of sizes) {
      assert.equal(parseChoice(size, "size", sizes), size);
    }
  });

  it("refuses anything else, and names the values in the order of the list", () => {
    for (const value of ["MEDIUM", "small", " SMALL", "", null, undefined, 1, ["SMALL"]]) {
      assert.throws(() => parseChoice(value, "size", sizes), {
        statusCode: 400,
        message: "size must be one of SMALL, LARGE.",
      });
    }
  });
});
