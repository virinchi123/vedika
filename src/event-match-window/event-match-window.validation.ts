import { EventMatchWindow } from "../generated/prisma/enums.js";
import { ensureObject, parseChoice } from "../lib/crud-validation.js";

export const parseEventMatchWindowInput = (value: unknown): EventMatchWindow =>
  parseChoice(ensureObject(value, "body").window, "window", Object.values(EventMatchWindow));
