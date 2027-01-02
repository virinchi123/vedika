import { HttpError } from "../auth/http-error.js";
import { parseCursorPageParams, type CursorPageParams } from "./listing.js";

const maxChanges = 100;

type CreateCrudValidatorsOptions<TPayload, TCursor> = {
  idFieldName: string;
  parseCursor: (value: string) => TCursor;
  parseCreateBody: (body: Record<string, unknown>) => TPayload;
};

export const ensureObject = (value: unknown, fieldName: string): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(400, `${fieldName} must be an object.`);
  }

  return value as Record<string, unknown>;
};

// A list that is left out has no items.
export const parseList = <TItem>(
  value: unknown,
  fieldName: string,
  parseItem: (item: unknown, itemName: string) => TItem,
): TItem[] => {
  if (value === undefined) {
    return [];
  }

  if (!Array.isArray(value)) {
    throw new HttpError(400, `${fieldName} must be an array.`);
  }

  return value.map((item, index) => parseItem(item, `${fieldName}[${index}]`));
};

// Ids of other records, each once.
export const parseIds = (value: unknown, fieldName: string): string[] => [
  ...new Set(parseList(value, fieldName, parseId)),
];

// Undefined for what is left out, which then stays as it is.
export const parseIfSent = <TValue>(
  body: Record<string, unknown>,
  fieldName: string,
  parse: (value: unknown, fieldName: string) => TValue,
): TValue | undefined => (body[fieldName] === undefined ? undefined : parse(body[fieldName], fieldName));

export const assertChangeCount = (count: number): void => {
  if (count > maxChanges) {
    throw new HttpError(400, `At most ${maxChanges} changes can be saved at once.`);
  }
};

// The same as parseList for the changes of one request, which are limited in number.
export const parseChanges: typeof parseList = (value, fieldName, parseItem) => {
  if (Array.isArray(value)) {
    assertChangeCount(value.length);
  }

  return parseList(value, fieldName, parseItem);
};

export const assertNoRepeats = (ids: string[], label: string): void => {
  if (new Set(ids).size < ids.length) {
    throw new HttpError(400, `Each ${label} can be changed only once.`);
  }
};

export const ensureRequiredString = (value: unknown, fieldName: string): string => {
  if (typeof value !== "string") {
    throw new HttpError(400, `${fieldName} must be a string.`);
  }

  const normalizedValue = value.trim();

  if (!normalizedValue) {
    throw new HttpError(400, `${fieldName} is required.`);
  }

  return normalizedValue;
};

/** One of these values. The error names them in the order of the list. */
export const parseChoice = <TChoice extends string>(
  value: unknown,
  fieldName: string,
  choices: readonly TChoice[],
): TChoice => {
  const choice = choices.find((each) => each === value);

  if (choice === undefined) {
    throw new HttpError(400, `${fieldName} must be one of ${choices.join(", ")}.`);
  }

  return choice;
};

/** The same, with spaces around the value ignored. */
export const parseTrimmedChoice: typeof parseChoice = (value, fieldName, choices) =>
  parseChoice(typeof value === "string" ? value.trim() : value, fieldName, choices);

export const ensureBoolean = (value: unknown, fieldName: string): boolean => {
  if (typeof value !== "boolean") {
    throw new HttpError(400, `${fieldName} must be a boolean.`);
  }

  return value;
};

export const parseOptionalBooleanQueryParam = (
  value: unknown,
  fieldName: string,
): boolean => {
  if (value === undefined || value === null) {
    return false;
  }

  if (Array.isArray(value) || typeof value !== "string") {
    throw new HttpError(400, `${fieldName} must be a boolean.`);
  }

  const normalizedValue = value.trim().toLowerCase();

  if (normalizedValue === "true") {
    return true;
  }

  if (normalizedValue === "false" || normalizedValue === "") {
    return false;
  }

  throw new HttpError(400, `${fieldName} must be a boolean.`);
};

// PostgreSQL can't store a null character, and the others don't belong in a name or an id.
export const assertNoControlCharacters = (value: string, fieldName: string): void => {
  if (/\p{Cc}/u.test(value)) {
    throw new HttpError(400, `${fieldName} must not contain control characters.`);
  }
};

/** Text that people write or paste, so it can have tabs and line breaks. */
export const parseRequiredText = (value: unknown, fieldName: string): string => {
  const text = ensureRequiredString(value, fieldName);
  assertNoControlCharacters(text.replace(/[\t\r\n]/g, ""), fieldName);

  return text;
};

/** The same, with null when it is left out or blank. */
export const parseOptionalText = (value: unknown, fieldName: string): string | null =>
  value === undefined || value === null || (typeof value === "string" && !value.trim())
    ? null
    : parseRequiredText(value, fieldName);

export const parseId = (value: unknown, fieldName: string): string => {
  const id = ensureRequiredString(value, fieldName);
  assertNoControlCharacters(id, fieldName);

  return id;
};

export const parseOptionalId = (value: unknown, fieldName: string): string | null => {
  if (value === undefined || value === null || (typeof value === "string" && !value.trim())) {
    return null;
  }

  return parseId(value, fieldName);
};

export const createCrudValidators = <TPayload, TCursor>({
  idFieldName,
  parseCursor,
  parseCreateBody,
}: CreateCrudValidatorsOptions<TPayload, TCursor>) => {
  return {
    parseId: (value: unknown): string => {
      return parseId(value, idFieldName);
    },

    parseListInput: (value: unknown): CursorPageParams<TCursor> => {
      return parseCursorPageParams(value, {
        parseCursor,
      });
    },

    parseCreateInput: (value: unknown): TPayload => {
      return parseCreateBody(ensureObject(value, "body"));
    },
  };
};
