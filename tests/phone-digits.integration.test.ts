import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { prisma } from "../src/lib/prisma.js";
import { setupIntegrationTestLifecycle } from "./integration-test-utils.js";

setupIntegrationTestLifecycle();

const readDigits = async (value: string | null): Promise<string | null> => {
  const [row] = await prisma.$queryRaw<Array<{ digits: string | null }>>`
    SELECT phone_digits(${value}::text) AS digits
  `;

  return row!.digits;
};

describe("phone_digits", () => {
  for (const [label, value, digits] of [
    ["ten digits", "9876543210", "9876543210"],
    ["spaces", " 98765 43210 ", "9876543210"],
    ["dashes and brackets", "(98765)-432-10", "9876543210"],
    ["+91", "+91 98765 43210", "9876543210"],
    ["91", "919876543210", "9876543210"],
    ["091", "091-9876543210", "9876543210"],
    ["0091", "0091 9876543210", "9876543210"],
    ["a leading 0", "09876543210", "9876543210"],
    ["+91 and a leading 0", "+91 09876543210", "9876543210"],
    ["a number that itself begins with 91", "9123456780", "9123456780"],
    ["the same number with +91", "+91 9123456780", "9123456780"],
    ["a word beside the number", "Home 98765 43210", "9876543210"],
  ] as const) {
    it(`reads ten digits from ${label}`, async () => {
      assert.equal(await readDigits(value), digits);
    });
  }

  for (const [label, value] of [
    ["nine digits", "987654321"],
    ["nine digits after a 0", "0987654321"],
    ["two numbers in one field", "9876543210, 9123456780"],
    ["another country with +", "+44 9876543210"],
    ["another country with 00", "0044 9876543210"],
    ["words", "not known"],
    ["an empty text", ""],
    ["nothing", null],
  ] as const) {
    it(`gives null for ${label}`, async () => {
      assert.equal(await readDigits(value), null);
    });
  }

  for (const column of ["phoneNumber1", "phoneNumber2", "phoneNumber3"]) {
    it(`finds events by ${column} through an index`, async () => {
      const plan = await prisma.$transaction(async (transactionClient) => {
        // A table this small would be read as a whole.
        await transactionClient.$executeRaw`SET LOCAL enable_seqscan = off`;

        return transactionClient.$queryRawUnsafe<Array<{ "QUERY PLAN": string }>>(
          `EXPLAIN SELECT "id" FROM "EventBooking" WHERE phone_digits("${column}") = '9876543210'`,
        );
      });

      assert.match(plan.map((line) => line["QUERY PLAN"]).join("\n"), new RegExp(`EventBooking_${column}_digits_idx`));
    });
  }
});
