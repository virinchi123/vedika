import type {
  CallRecordGetPayload,
  CallRecordSelect,
} from "../generated/prisma/models/CallRecord.js";
import { Prisma } from "../generated/prisma/client.js";
import { HttpError } from "../auth/http-error.js";
import {
  buildOccurredAtDescCursorOrderBy,
  buildOccurredAtDescCursorWhere,
  buildCursorPage,
  getOccurredAtCursor,
  type OccurredAtCursor,
  type CursorListResult,
  type CursorPageParams,
} from "../lib/listing.js";
import { prisma } from "../lib/prisma.js";
import { GoogleCloudCallRecordStorage, type CallRecordStorage, type CallRecordingObject } from "./call-record-storage.js";
import {
  importFinalizedCallRecording,
  type CallRecordSyncResult,
  type FinalizedCallRecordImportOutcome,
} from "./call-record-import.js";
import { syncCallRecords, type CallRecordSyncInput } from "./call-record-sync.js";

const callRecordSelect = {
  id: true,
  createdAt: true,
  updatedAt: true,
  occurredAt: true,
  callerNumber: true,
  receiverNumber: true,
  fileId: true,
  customerInteractionId: true,
  file: {
    select: {
      gcsPath: true,
    },
  },
} satisfies CallRecordSelect;

type CallRecordRecord = CallRecordGetPayload<{
  select: typeof callRecordSelect;
}>;

export type CallRecordResponse = Omit<CallRecordRecord, "file"> & {
  gcsPath: string | null;
};
export type CallRecordListCursor = OccurredAtCursor;
export type ListCallRecordsInput = CursorPageParams<CallRecordListCursor> & {
  phoneNumber: string | null;
  fromDate: Date | null;
  toDate: Date | null;
};
export type ListCallRecordsResponse = CursorListResult<CallRecordResponse>;

const callRecordNotFoundError = () => new HttpError(404, "Call record not found.");
let callRecordStorage: CallRecordStorage = new GoogleCloudCallRecordStorage();

const toCallRecordResponse = ({ file, ...callRecord }: CallRecordRecord): CallRecordResponse => ({
  ...callRecord,
  gcsPath: file?.gcsPath ?? null,
});

export const setCallRecordStorageForTesting = (storage: CallRecordStorage): void => {
  callRecordStorage = storage;
};

export const resetCallRecordStorageForTesting = (): void => {
  callRecordStorage = new GoogleCloudCallRecordStorage();
};

export const syncImportedCallRecords = (input: CallRecordSyncInput): Promise<CallRecordSyncResult> =>
  syncCallRecords(input, callRecordStorage);

export const importFinalizedCallRecord = (
  object: CallRecordingObject,
): Promise<FinalizedCallRecordImportOutcome> => importFinalizedCallRecording(object);

/** Only where the length is missing. Finds the calls by the stored path of their recording. */
export const fillInMissingDurations = async (
  recordings: { path: string; durationMs: number | null }[],
): Promise<void> => {
  const known = recordings.filter(({ durationMs }) => durationMs !== null);

  if (known.length === 0) {
    return;
  }

  // Locked by id, so that two runs at the same time wait for each other. The time is in UTC, as Prisma writes it.
  await prisma.$executeRaw`
    WITH missing AS (
      SELECT "CallRecord"."id", known."durationMs"
      FROM unnest(${known.map(({ path }) => path)}::text[], ${known.map(({ durationMs }) => durationMs)}::int[])
        AS known("path", "durationMs")
      JOIN "File" ON "File"."gcsPath" = known."path"
      JOIN "CallRecord" ON "CallRecord"."fileId" = "File"."id"
      WHERE "CallRecord"."durationMs" IS NULL
      ORDER BY "CallRecord"."id"
      FOR NO KEY UPDATE OF "CallRecord"
    )
    UPDATE "CallRecord"
    SET "durationMs" = missing."durationMs", "updatedAt" = now() AT TIME ZONE 'UTC'
    FROM missing
    WHERE "CallRecord"."id" = missing."id"
  `;
};

export const getCallRecordById = async (id: string): Promise<CallRecordResponse> => {
  const callRecord = await prisma.callRecord.findUnique({
    where: {
      id,
    },
    select: callRecordSelect,
  });

  if (callRecord === null) {
    throw callRecordNotFoundError();
  }

  return toCallRecordResponse(callRecord);
};

export const listCallRecords = async ({
  limit,
  cursor,
  phoneNumber,
  fromDate,
  toDate,
}: ListCallRecordsInput): Promise<ListCallRecordsResponse> => {
  const whereConditions: Prisma.CallRecordWhereInput[] = [];
  const cursorWhere = buildOccurredAtDescCursorWhere(cursor);

  if (cursorWhere !== undefined) {
    whereConditions.push(cursorWhere);
  }

  if (phoneNumber !== null) {
    whereConditions.push({
      OR: [
        {
          callerNumber: phoneNumber,
        },
        {
          receiverNumber: phoneNumber,
        },
      ],
    });
  }

  if (fromDate !== null) {
    whereConditions.push({
      occurredAt: {
        gte: fromDate,
      },
    });
  }

  if (toDate !== null) {
    whereConditions.push({
      occurredAt: {
        lt: toDate,
      },
    });
  }

  const callRecords = await prisma.callRecord.findMany({
    where:
      whereConditions.length === 0
        ? undefined
        : whereConditions.length === 1
          ? whereConditions[0]
          : {
              AND: whereConditions,
            },
    orderBy: buildOccurredAtDescCursorOrderBy(),
    take: limit + 1,
    select: callRecordSelect,
  });

  return buildCursorPage({
    items: callRecords.map(toCallRecordResponse),
    limit,
    getCursor: getOccurredAtCursor,
  });
};
