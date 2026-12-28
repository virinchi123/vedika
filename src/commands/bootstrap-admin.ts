// Creates the first Admin, or resets an existing Admin's password. Prints only the user id.
// See docs/production-maintenance-handoff.md.
import { isHttpError } from "../auth/http-error.js";

const allowedKeys = ["name", "phoneNumber", "password", "existingEmail"];

const fail = (message: string): void => {
  console.error(message);
  process.exitCode = 1;
};

const readInput = (): object | null => {
  try {
    const input: unknown = JSON.parse(process.env.BOOTSTRAP_ADMIN_JSON ?? "");

    return typeof input === "object" && !Array.isArray(input) ? input : null;
  } catch {
    // The parser's own message quotes the input.
    return null;
  }
};

// Loaded here, not imported above, so that a settings error is reported without Node printing the values.
const loadSettings = async (): Promise<boolean> => {
  try {
    await import("../config/env.js");
    return true;
  } catch (error) {
    fail(`Check DATABASE_URL and the other settings: ${error instanceof Error ? error.message : "unknown error"}`);
    return false;
  }
};

const describeFailure = (error: unknown): string => {
  if (isHttpError(error)) {
    return error.message;
  }

  // Only the code: a database error's own text can contain names, numbers and addresses.
  const code = error instanceof Error && "code" in error ? String(error.code) : "";

  // Prisma's transaction timeout: no connection in time, or a long wait for the lock on user changes.
  if (code === "P2028") {
    return "The database didn't answer in time, or someone else was changing users. Try again. If it keeps happening, check DATABASE_URL and that the database can be reached.";
  }

  const safeCode = /^(P\d{4}|E[A-Z]+)$/.test(code) ? code : "no code";

  return `The command stopped with an unexpected error (${safeCode}). Check that DATABASE_URL is right, the database can be reached and every migration has run.`;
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

await run().catch((error: unknown) => fail(describeFailure(error)));
