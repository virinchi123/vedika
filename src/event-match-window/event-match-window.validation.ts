import { HttpError } from "../auth/http-error.js";
import { EventMatchWindow } from "../generated/prisma/enums.js";
import { ensureObject } from "../lib/crud-validation.js";

const eventMatchWindows = Object.values(EventMatchWindow);

export const parseEventMatchWindowInput = (value: unknown): EventMatchWindow => {
  const body = ensureObject(value, "body");
  const window = eventMatchWindows.find((option) => option === body.window);

  if (window === undefined) {
    throw new HttpError(400, `window must be one of ${eventMatchWindows.join(", ")}.`);
  }

  return window;
};
