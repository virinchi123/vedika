/**
 * The status, or the code of a system or database error, for logs and command output. Never the message: it can hold a
 * name, a phone number, a path or a link.
 */
export const getErrorCode = (error: unknown): number | string => {
  const { code, status } = (error ?? {}) as { code?: unknown; status?: unknown };

  if (typeof code === "number" || (typeof code === "string" && /^(E[A-Z0-9_]+|P\d{4})$/.test(code))) {
    return code;
  }

  return typeof status === "number" ? status : "unclassified";
};
