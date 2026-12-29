// What the commands in src/commands share. It must not import the settings: see loadSettings.
import { isHttpError } from "../auth/http-error.js";

export const fail = (message: string): void => {
  console.error(message);
  process.exitCode = 1;
};

// Loaded here, not imported above, so that a settings error is reported without Node printing the values.
export const loadSettings = async (): Promise<boolean> => {
  try {
    await import("../config/env.js");
    return true;
  } catch (error) {
    fail(`Check DATABASE_URL and the other settings: ${error instanceof Error ? error.message : "unknown error"}`);
    return false;
  }
};

// The code of a system or database error. Their own text can contain names, numbers and addresses.
export const getSafeErrorCode = (error: unknown): string => {
  const code = error instanceof Error && "code" in error ? String(error.code) : "";

  return /^(P\d{4}|E[A-Z]+)$/.test(code) ? code : "no code";
};

export const describeFailure = (error: unknown, otherTimeoutReason: string): string => {
  if (isHttpError(error)) {
    return error.message;
  }

  const code = getSafeErrorCode(error);

  // Prisma's transaction timeout: no connection in time, or a long wait for a lock.
  if (code === "P2028") {
    return `The database didn't answer in time, or ${otherTimeoutReason}. Try again. If it keeps happening, check DATABASE_URL and that the database can be reached.`;
  }

  return `The command stopped with an unexpected error (${code}). Check that DATABASE_URL is right, the database can be reached and every migration has run.`;
};
