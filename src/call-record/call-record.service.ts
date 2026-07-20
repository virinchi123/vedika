import { createHash } from "node:crypto";
import { Prisma } from "../generated/prisma/client.js";
import { HttpError } from "../auth/http-error.js";
import {
  customerInteractionSelect,
  serializeCustomerInteraction,
} from "../customer-interaction/customer-interaction.service.js";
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
import { GoogleCloudCallRecordStorage, type CallRecordStorage } from "./call-record-storage.js";
import {
  callRecordSelect,
  type CallRecordCustomerInteractionClaimResponse,
  type CallRecordResponse,
} from "./call-record.response.js";
import {
  getCallRecordingDirectionFromPath,
  syncCallRecords,
  type CallRecordSyncInput,
  type CallRecordSyncResult,
} from "./call-record-sync.js";

export type { CallRecordResponse } from "./call-record.response.js";
export type CallRecordListCursor = OccurredAtCursor;
export type ListCallRecordsInput = CursorPageParams<CallRecordListCursor> & {
  phoneNumber: string | null;
  customerInteractionId: string | null;
  unlinkedOnly: boolean;
};
export type ListCallRecordsResponse = CursorListResult<CallRecordResponse>;
export type CallRecordCustomerInteractionAssociationInput = {
  customerInteractionId: string | null;
  expectedCustomerInteractionId: string | null;
};
export type CallRecordCustomerInteractionClaimInput = {
  expectedCustomerInteractionId: string | null;
};

const callRecordNotFoundError = () => new HttpError(404, "Call record not found.");
let callRecordStorage: CallRecordStorage = new GoogleCloudCallRecordStorage();
const customerInteractionNotFoundError = () => new HttpError(404, "Customer interaction not found.");
const callRecordAssociationChangedError = () =>
  new HttpError(409, "Call record association changed. Reload and retry.");
const claimedCallRecordAssociationImmutableError = () =>
  new HttpError(
    409,
    "A claimed call record cannot be reassigned. Change its event-booking links instead.",
  );
const callRecordClaimStateConflictError = () =>
  new HttpError(409, "Call record claim state is inconsistent. Contact support.");
const callRecordCannotCreateInteractionError = () =>
  new HttpError(
    409,
    "Call record does not have a valid incoming or outgoing recording path.",
  );

const isForeignKeyError = (error: unknown): boolean =>
  error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2003";

const isUniqueConstraintError = (error: unknown): boolean =>
  error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";

const getClaimedCustomerInteractionId = (callRecordId: string): string => {
  const hex = createHash("sha256")
    .update(`call-record-customer-interaction:${callRecordId}`)
    .digest("hex")
    .slice(0, 32)
    .split("");

  // Use UUID v8 (application-defined) and RFC variant bits so the SHA-256
  // derived identifier remains distinguishable from random UUIDs.
  hex[12] = "8";
  hex[16] = ((Number.parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  const value = hex.join("");
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
};

export const setCallRecordStorageForTesting = (storage: CallRecordStorage): void => {
  callRecordStorage = storage;
};

export const resetCallRecordStorageForTesting = (): void => {
  callRecordStorage = new GoogleCloudCallRecordStorage();
};

export const syncImportedCallRecords = (input: CallRecordSyncInput): Promise<CallRecordSyncResult> =>
  syncCallRecords(input, callRecordStorage);

const assertCustomerInteractionExists = async (id: string | null): Promise<void> => {
  if (id === null) return;
  const record = await prisma.customerInteraction.findUnique({ where: { id }, select: { id: true } });
  if (record === null) throw customerInteractionNotFoundError();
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

  return callRecord;
};

export const listCallRecords = async ({
  limit,
  cursor,
  phoneNumber,
  customerInteractionId,
  unlinkedOnly,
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

  if (customerInteractionId !== null) {
    whereConditions.push({ customerInteractionId });
  }

  if (unlinkedOnly) {
    whereConditions.push({ customerInteractionId: null });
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
    items: callRecords,
    limit,
    getCursor: getOccurredAtCursor,
  });
};

export const associateCallRecordCustomerInteraction = async (
  id: string,
  data: CallRecordCustomerInteractionAssociationInput,
): Promise<CallRecordResponse> => {
  try {
    return await prisma.$transaction(async (tx) => {
      // Application association writers serialize without taking the CallRecord
      // row first. CustomerInteraction deletion locks its parent before the
      // restrictive FK check, so we preserve that parent -> child lock order.
      await tx.$queryRaw<Array<{ lock: string }>>`
        SELECT pg_advisory_xact_lock(
          hashtext('call-record-association'),
          hashtext(${id})
        )::text AS "lock"
      `;

      const snapshot = await tx.callRecord.findUnique({
        where: { id },
        select: { customerInteractionId: true },
      });
      if (snapshot === null) throw callRecordNotFoundError();

      const interactionIds = [
        snapshot.customerInteractionId,
        data.customerInteractionId,
      ].filter((value): value is string => value !== null);
      const sortedInteractionIds = [...new Set(interactionIds)].sort();
      if (sortedInteractionIds.length > 0) {
        const lockedInteractions = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT "id"
          FROM "CustomerInteraction"
          WHERE "id" IN (${Prisma.join(sortedInteractionIds)})
          ORDER BY "id"
          FOR KEY SHARE
        `;
        if (
          data.customerInteractionId !== null &&
          !lockedInteractions.some((interaction) => interaction.id === data.customerInteractionId)
        ) {
          throw customerInteractionNotFoundError();
        }
      }

      const lockedCallRecords = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT "id"
        FROM "CallRecord"
        WHERE "id" = ${id}
        FOR UPDATE
      `;
      if (lockedCallRecords.length === 0) throw callRecordNotFoundError();

      const current = await tx.callRecord.findUnique({
        where: { id },
        select: { customerInteractionId: true },
      });
      if (current === null) throw callRecordNotFoundError();
      if (
        current.customerInteractionId !== snapshot.customerInteractionId ||
        current.customerInteractionId !== data.expectedCustomerInteractionId
      ) {
        throw callRecordAssociationChangedError();
      }

      if (
        current.customerInteractionId === getClaimedCustomerInteractionId(id) &&
        data.customerInteractionId !== current.customerInteractionId
      ) {
        throw claimedCallRecordAssociationImmutableError();
      }

      return tx.callRecord.update({
        where: { id },
        data: { customerInteractionId: data.customerInteractionId },
        select: callRecordSelect,
      });
    });
  } catch (error) {
    if (isForeignKeyError(error)) {
      await assertCustomerInteractionExists(data.customerInteractionId);
    }
    throw error;
  }
};

/**
 * Idempotently claims a synced call by creating its pathless phone interaction
 * and assigning the CallRecord in the same transaction. A retry after a lost
 * response returns the existing association instead of creating a second,
 * undiscoverable interaction.
 */
export const claimCallRecordCustomerInteraction = async (
  id: string,
  data: CallRecordCustomerInteractionClaimInput,
): Promise<CallRecordCustomerInteractionClaimResponse> => {
  try {
    return await prisma.$transaction(async (tx) => {
      // Share the same lock namespace as PATCH so every application association
      // writer for one call is serialized.
      await tx.$queryRaw<Array<{ lock: string }>>`
        SELECT pg_advisory_xact_lock(
          hashtext('call-record-association'),
          hashtext(${id})
        )::text AS "lock"
      `;

      const snapshot = await tx.callRecord.findUnique({
        where: { id },
        select: { customerInteractionId: true },
      });
      if (snapshot === null) throw callRecordNotFoundError();

      // Deletion locks the parent before the restrictive FK check. Match that
      // parent -> CallRecord order whenever an association exists.
      if (snapshot.customerInteractionId !== null) {
        await tx.$queryRaw<Array<{ id: string }>>`
          SELECT "id"
          FROM "CustomerInteraction"
          WHERE "id" = ${snapshot.customerInteractionId}
          FOR KEY SHARE
        `;
      }

      const lockedCallRecords = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT "id"
        FROM "CallRecord"
        WHERE "id" = ${id}
        FOR UPDATE
      `;
      if (lockedCallRecords.length === 0) throw callRecordNotFoundError();

      const current = await tx.callRecord.findUnique({
        where: { id },
        select: {
          customerInteractionId: true,
          occurredAt: true,
          file: { select: { gcsPath: true } },
        },
      });
      if (current === null) throw callRecordNotFoundError();
      if (current.customerInteractionId !== snapshot.customerInteractionId) {
        throw callRecordAssociationChangedError();
      }

      if (current.customerInteractionId !== null) {
        if (
          data.expectedCustomerInteractionId !== null &&
          data.expectedCustomerInteractionId !== current.customerInteractionId
        ) {
          throw callRecordAssociationChangedError();
        }

        const callRecord = await tx.callRecord.findUnique({
          where: { id },
          select: callRecordSelect,
        });
        if (callRecord === null) throw callRecordNotFoundError();
        const customerInteraction = await tx.customerInteraction.findUnique({
          where: { id: current.customerInteractionId },
          select: customerInteractionSelect,
        });
        if (customerInteraction === null) throw callRecordAssociationChangedError();
        return {
          callRecord,
          customerInteraction: serializeCustomerInteraction(customerInteraction),
        };
      }

      if (data.expectedCustomerInteractionId !== null) {
        throw callRecordAssociationChangedError();
      }

      const direction =
        current.file === null
          ? null
          : getCallRecordingDirectionFromPath(current.file.gcsPath);
      if (direction === null) throw callRecordCannotCreateInteractionError();

      const claimedCustomerInteractionId = getClaimedCustomerInteractionId(id);
      const existingClaimInteraction = await tx.customerInteraction.findUnique({
        where: { id: claimedCustomerInteractionId },
        select: { id: true },
      });
      if (existingClaimInteraction !== null) {
        throw callRecordClaimStateConflictError();
      }

      const customerInteraction = await tx.customerInteraction.create({
        data: {
          id: claimedCustomerInteractionId,
          interactionType: direction === "incoming" ? "PHONE_IN" : "PHONE_OUT",
          occurredAt: current.occurredAt,
        },
        select: { id: true },
      });

      const callRecord = await tx.callRecord.update({
        where: { id },
        data: { customerInteractionId: customerInteraction.id },
        select: callRecordSelect,
      });

      const claimedInteraction = await tx.customerInteraction.findUnique({
        where: { id: customerInteraction.id },
        select: customerInteractionSelect,
      });
      if (claimedInteraction === null) throw callRecordAssociationChangedError();

      return {
        callRecord,
        customerInteraction: serializeCustomerInteraction(claimedInteraction),
      };
    });
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      throw callRecordClaimStateConflictError();
    }
    throw error;
  }
};
