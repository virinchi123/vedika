import { HttpError } from "../auth/http-error.js";
import { assertNoControlCharacters, ensureRequiredString } from "./crud-validation.js";

const maxNameLength = 80;

// Makes names that look the same the same text. Zero-width joiners stay, because Indic text needs them.
const normalizeName = (name: string): string => name.replace(/[\u200B\uFEFF]/g, "").normalize("NFC");

// The label starts the error messages, such as "Service category name".
export const parseDisplayName = (value: unknown, label: string): string => {
  const name = ensureRequiredString(typeof value === "string" ? normalizeName(value) : value, label);

  if (name.length > maxNameLength) {
    throw new HttpError(400, `${label} must be ${maxNameLength} characters or fewer.`);
  }

  assertNoControlCharacters(name, label);

  return name;
};
