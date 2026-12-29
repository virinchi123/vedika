import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { Prisma } from "../src/generated/prisma/client.js";
import { getErrorCode } from "../src/lib/error-code.js";

const withFields = (fields: object): Error => Object.assign(new Error("private detail"), fields);

describe("the code of an error", () => {
  for (const [name, error, code] of [
    ["a numeric code", withFields({ code: 503 }), 503],
    ["a status", withFields({ status: 404 }), 404],
    ["a system error", withFields({ code: "ECONNRESET" }), "ECONNRESET"],
    ["a Node error", withFields({ code: "ERR_STREAM_PREMATURE_CLOSE" }), "ERR_STREAM_PREMATURE_CLOSE"],
    [
      "a database error",
      new Prisma.PrismaClientKnownRequestError("private detail", { code: "P2028", clientVersion: "test" }),
      "P2028",
    ],
  ] as const) {
    it(`is that of ${name}`, () => assert.equal(getErrorCode(error), code));
  }

  it("is never a text that could hold a name, a number or a link", () => {
    for (const text of ["919876500010", "P98765000", "P2028 9876500010", "ECONNRESET 9876500010", "Error", "https://example.com"]) {
      for (const error of [withFields({ code: text }), withFields({ status: text }), new Error(text), text]) {
        assert.equal(getErrorCode(error), "unclassified", text);
      }
    }

    for (const nothing of [null, undefined, {}]) {
      assert.equal(getErrorCode(nothing), "unclassified");
    }
  });
});
