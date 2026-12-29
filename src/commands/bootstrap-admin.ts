// Creates the first Admin, or resets an existing Admin's password. Prints only the user id.
// See docs/production-maintenance-handoff.md.
import { describeFailure, fail, loadSettings } from "../lib/command-line.js";

const allowedKeys = ["name", "phoneNumber", "password", "existingEmail"];

const readInput = (): object | null => {
  try {
    const input: unknown = JSON.parse(process.env.BOOTSTRAP_ADMIN_JSON ?? "");

    return typeof input === "object" && !Array.isArray(input) ? input : null;
  } catch {
    // The parser's own message quotes the input.
    return null;
  }
};

const run = async (): Promise<void> => {
  const input = readInput();

  if (input === null) {
    fail("BOOTSTRAP_ADMIN_JSON must be a JSON object with name, phoneNumber, password and, optionally, existingEmail.");
    return;
  }

  // A misspelled existingEmail would otherwise create a second account.
  if (Object.keys(input).some((key) => !allowedKeys.includes(key))) {
    fail(
      "BOOTSTRAP_ADMIN_JSON has a key other than name, phoneNumber, password and existingEmail. Check the spelling, including capital letters.",
    );
    return;
  }

  if (!(await loadSettings())) {
    return;
  }

  const { bootstrapAdmin } = await import("../user/bootstrap-admin.js");
  const { prisma } = await import("../lib/prisma.js");

  try {
    // bootstrapAdmin checks every value itself.
    const { userId } = await bootstrapAdmin(input as Parameters<typeof bootstrapAdmin>[0]);
    console.log(userId);
  } finally {
    await prisma.$disconnect();
  }
};

await run().catch((error: unknown) => fail(describeFailure(error, "someone else was changing users")));
