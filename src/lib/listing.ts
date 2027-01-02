import { HttpError } from "../auth/http-error.js";

const defaultListLimit = 20;
const maxListLimit = 100;
/** For the lists that the app reads from the first item to the last. */
export const wholeListMaxLimit = 500;

type ParseCursorPageParamsOptions<TCursor> = {
  defaultLimit?: number;
  maxLimit?: number;
  parseCursor: (value: string) => TCursor;
};

export type CursorPageParams<TCursor> = {
  limit: number;
  cursor: TCursor | null;
};

/** Where a page ends in a list that is sorted by this date and then by id. */
export type DateCursor<TField extends string> = Record<TField, Date> & { id: string };

export type CreatedAtCursor = DateCursor<"createdAt">;

export type OccurredAtCursor = DateCursor<"occurredAt">;

export type PageInfo = {
  limit: number;
  hasNextPage: boolean;
  nextCursor: string | null;
};

export type CursorListResult<TItem> = {
  items: TItem[];
  pageInfo: PageInfo;
};

const ensureQueryObject = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(400, "query must be an object.");
  }

  return value as Record<string, unknown>;
};

const parseOptionalQueryString = (value: unknown, fieldName: string): string | null => {
  if (value === undefined || value === null) {
    return null;
  }

  if (Array.isArray(value) || typeof value !== "string") {
    throw new HttpError(400, `${fieldName} must be a string.`);
  }

  return value;
};

const parseLimit = (value: string | null, defaultLimit: number, configuredMaxLimit: number): number => {
  if (value === null) {
    return defaultLimit;
  }

  if (!/^\d+$/.test(value)) {
    throw new HttpError(400, "limit must be a positive integer.");
  }

  const parsedLimit = Number(value);

  if (!Number.isSafeInteger(parsedLimit) || parsedLimit < 1) {
    throw new HttpError(400, "limit must be a positive integer.");
  }

  return Math.min(parsedLimit, configuredMaxLimit);
};

export const parseCursorPageParams = <TCursor>(
  value: unknown,
  { defaultLimit = defaultListLimit, maxLimit = maxListLimit, parseCursor }: ParseCursorPageParamsOptions<TCursor>,
): CursorPageParams<TCursor> => {
  const query = ensureQueryObject(value);
  const cursorValue = parseOptionalQueryString(query.cursor, "cursor");

  return {
    limit: parseLimit(parseOptionalQueryString(query.limit, "limit"), defaultLimit, maxLimit),
    cursor: cursorValue === null ? null : parseCursor(cursorValue),
  };
};

export const encodeCursor = <TCursor>(value: TCursor): string => {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
};

export const decodeCursor = <TCursor extends object>(value: string, fieldName: string): TCursor => {
  let decodedCursor: unknown;

  try {
    decodedCursor = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
  } catch {
    decodedCursor = null;
  }

  // PostgreSQL can't store a null character, so it fails on a value that has one.
  if (
    typeof decodedCursor !== "object" ||
    decodedCursor === null ||
    Object.values(decodedCursor).some((field) => typeof field === "string" && field.includes("\0"))
  ) {
    throw new HttpError(400, `${fieldName} must be a valid cursor.`);
  }

  return decodedCursor as TCursor;
};

export const parseCursorDate = (value: unknown, fieldName: string): Date => {
  const date = typeof value === "string" ? new Date(value) : null;

  // The database rejects years before 1.
  if (date === null || Number.isNaN(date.getTime()) || date.getUTCFullYear() < 1) {
    throw new HttpError(400, `${fieldName} must be a valid cursor.`);
  }

  return date;
};

// Rows are sorted by age, so the ones added in one save are 1 ms apart, starting here.
export const getFirstTime = (existing: { createdAt: Date }[]): number =>
  Math.max(Date.now(), ...existing.map(({ createdAt }) => createdAt.getTime() + 1));

/** For a list that has the newest first by this date. Those with the same date are sorted by id. */
export const createNewestFirstPaging = <TField extends string>(
  dateField: TField,
  missingIdMessage = "cursor must be a valid cursor.",
) => {
  const withDate = <TValue>(value: TValue) => ({ [dateField]: value }) as Record<TField, TValue>;

  return {
    parseCursor: (value: string): DateCursor<TField> => {
      const decodedCursor = decodeCursor<Record<string, unknown>>(value, "cursor");
      const id = parseOptionalQueryString(decodedCursor.id, "cursor.id");

      if (id === null || !id.trim()) {
        throw new HttpError(400, missingIdMessage);
      }

      return { ...withDate(parseCursorDate(decodedCursor[dateField], "cursor")), id: id.trim() };
    },

    buildCursorWhere: (cursor: DateCursor<TField> | null) =>
      cursor === null
        ? undefined
        : {
            OR: [
              withDate({ lt: cursor[dateField] }),
              { ...withDate(cursor[dateField]), id: { lt: cursor.id } },
            ],
          },

    orderBy: [withDate("desc" as const), { id: "desc" as const }],

    getCursor: (item: DateCursor<TField>): DateCursor<TField> => ({ ...withDate(item[dateField]), id: item.id }),
  };
};

// These lists say what is missing, and the others only that the cursor is wrong. Apps may rely on either text.
export const createdAtPaging = createNewestFirstPaging("createdAt", "cursor.id is required.");

export const occurredAtPaging = createNewestFirstPaging("occurredAt");

export const buildCursorPage = <TItem, TCursor>({
  items,
  limit,
  getCursor,
}: {
  items: TItem[];
  limit: number;
  getCursor: (item: TItem) => TCursor;
}): CursorListResult<TItem> => {
  const hasNextPage = items.length > limit;
  const pageItems = hasNextPage ? items.slice(0, limit) : items;

  return {
    items: pageItems,
    pageInfo: {
      limit,
      hasNextPage,
      nextCursor: hasNextPage ? encodeCursor(getCursor(pageItems[pageItems.length - 1]!)) : null,
    },
  };
};
