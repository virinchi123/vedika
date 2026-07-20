import type {
  CustomerInteractionGetPayload,
  CustomerInteractionSelect,
} from "../generated/prisma/models/CustomerInteraction.js";
import { Prisma } from "../generated/prisma/client.js";
import type { CustomerInteractionType } from "../generated/prisma/enums.js";
import { HttpError } from "../auth/http-error.js";
import {
  buildCreatedAtDescCursorOrderBy,
  buildCreatedAtDescCursorWhere,
  buildCursorPage,
  getCreatedAtCursor,
  type CreatedAtCursor,
  type CursorListResult,
  type CursorPageParams,
} from "../lib/listing.js";
import { findUniqueConstraintMessage } from "../lib/prisma-errors.js";
import { prisma } from "../lib/prisma.js";

export const customerInteractionSelect = {
  id: true,
  createdAt: true,
  updatedAt: true,
  interactionType: true,
  occurredAt: true,
  ignored: true,
  voiceNote: {
    select: {
      id: true,
      fileId: true,
      file: { select: { gcsPath: true, extension: true, originalName: true } },
    },
  },
  eventBookings: {
    select: {
      id: true,
      customerName: true,
      bookingStart: true,
    },
    orderBy: {
      id: "asc",
    },
  },
  callRecords: {
    select: { id: true },
    orderBy: { id: "asc" },
  },
} satisfies CustomerInteractionSelect;

const customerInteractionMutationSelect = {
  id: true,
  interactionType: true,
  voiceNote: {
    select: {
      id: true,
      fileId: true,
      file: {
        select: {
          gcsPath: true,
        },
      },
    },
  },
} satisfies CustomerInteractionSelect;

type CustomerInteractionRecord = CustomerInteractionGetPayload<{
  select: typeof customerInteractionSelect;
}>;

type CustomerInteractionMutationRecord = CustomerInteractionGetPayload<{
  select: typeof customerInteractionMutationSelect;
}>;

export type VoiceNoteInput = {
  gcsPath: string;
  extension: string;
  originalName: string | null;
};

export type CreateCustomerInteractionInput = {
  interactionType: CustomerInteractionType;
  occurredAt: Date;
  eventBookingIds: string[];
  voiceNote?: VoiceNoteInput;
};

export type UpdateCustomerInteractionInput = {
  interactionType: CustomerInteractionType;
  occurredAt: Date;
  eventBookingIds: string[];
  expectedEventBookingIds: string[];
  expectedUpdatedAt: Date;
  expectedRecordingFileId: string | null | undefined;
  expectedRecordingGcsPath: string | null | undefined;
  voiceNote?: VoiceNoteInput | null;
  clearVoiceNote: boolean;
};

export type CustomerInteractionIgnoreInput = {
  ignored: boolean;
  expectedEventBookingIds: string[];
  expectedUpdatedAt: Date;
};

export type CustomerInteractionEventBookingAssociationInput = {
  eventBookingIds: string[];
  expectedEventBookingIds: string[];
  expectedUpdatedAt: Date;
};

export type CustomerInteractionResponse = Omit<
  CustomerInteractionRecord,
  "eventBookings" | "voiceNote" | "callRecords"
> & {
  eventBookingIds: string[];
  linkedEventBookings: Array<{
    id: string;
    customerName: string;
    bookingStart: Date;
  }>;
  callRecordIds: string[];
  voiceNoteId: string | null;
  recordingFileId: string | null;
  recordingGcsPath: string | null;
  recordingExtension: string | null;
  recordingOriginalName: string | null;
};

export type CustomerInteractionListCursor = CreatedAtCursor;
export type ListCustomerInteractionsInput = CursorPageParams<CustomerInteractionListCursor> & {
  eventBookingId: string | null;
  ignored: boolean | null;
  unlinkedOnly: boolean;
  occurredAtFrom: Date | null;
  occurredAtBefore: Date | null;
  phoneOnly: boolean;
  recordingGcsPath: string | null;
};
export type ListCustomerInteractionsResponse = CursorListResult<CustomerInteractionResponse>;

type PrismaClientLike = Prisma.TransactionClient | typeof prisma;

const fileConflictMessages = {
  gcsPath: "A file with that gcsPath already exists.",
} as const;

const eventBookingNotFoundError = () => new HttpError(404, "Event booking not found.");
const customerInteractionNotFoundError = () =>
  new HttpError(404, "Customer interaction not found.");
const customerInteractionLinksChangedError = () =>
  new HttpError(
    409,
    "Customer interaction event-booking links changed. Reload and retry.",
  );
const customerInteractionRecordingChangedError = () =>
  new HttpError(409, "Customer interaction recording changed. Reload and retry.");
const customerInteractionChangedError = () =>
  new HttpError(409, "Customer interaction changed. Reload and retry.");
const ignoredCustomerInteractionLinkError = () =>
  new HttpError(
    409,
    "Cannot link an ignored customer interaction. Undo ignore and retry.",
  );
const isForeignKeyError = (error: unknown): boolean => {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2003";
};

const isMissingRecordError = (error: unknown): boolean => {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025";
};

const throwFileConflictError = (error: unknown): never => {
  const conflictMessage = findUniqueConstraintMessage(error, fileConflictMessages);

  if (conflictMessage !== null) {
    throw new HttpError(409, conflictMessage);
  }

  throw error;
};

export const serializeCustomerInteraction = (
  customerInteraction: CustomerInteractionRecord,
): CustomerInteractionResponse => {
  const {
    eventBookings,
    callRecords,
    voiceNote,
    ...customerInteractionData
  } = customerInteraction;

  return {
    ...customerInteractionData,
    eventBookingIds: eventBookings.map((eventBooking) => eventBooking.id),
    linkedEventBookings: eventBookings.map((eventBooking) => ({
      id: eventBooking.id,
      customerName: eventBooking.customerName,
      bookingStart: eventBooking.bookingStart,
    })),
    callRecordIds: callRecords.map((callRecord) => callRecord.id),
    voiceNoteId: voiceNote?.id ?? null,
    recordingFileId: voiceNote?.fileId ?? null,
    recordingGcsPath: voiceNote?.file.gcsPath ?? null,
    recordingExtension: voiceNote?.file.extension ?? null,
    recordingOriginalName: voiceNote?.file.originalName ?? null,
  };
};

const assertEventBookingsExist = async (
  db: PrismaClientLike,
  eventBookingIds: string[],
): Promise<void> => {
  if (eventBookingIds.length === 0) {
    return;
  }

  const eventBookings = await db.eventBooking.findMany({
    where: {
      id: {
        in: eventBookingIds,
      },
    },
    select: {
      id: true,
    },
  });

  if (eventBookings.length !== eventBookingIds.length) {
    throw eventBookingNotFoundError();
  }
};

const findMissingEventBookingReferenceError = async (
  eventBookingIds: string[],
): Promise<HttpError | null> => {
  const uniqueIds = [...new Set(eventBookingIds)];
  if (uniqueIds.length === 0) return null;

  const eventBookings = await prisma.eventBooking.findMany({
    where: { id: { in: uniqueIds } },
    select: { id: true },
  });
  return eventBookings.length === uniqueIds.length
    ? null
    : eventBookingNotFoundError();
};

const findMissingInteractionLinkReferenceError = async (
  id: string,
  eventBookingIds: string[],
): Promise<HttpError | null> => {
  const customerInteraction = await prisma.customerInteraction.findUnique({
    where: { id },
    select: { id: true },
  });
  if (customerInteraction === null) return customerInteractionNotFoundError();

  return findMissingEventBookingReferenceError(eventBookingIds);
};

const getCustomerInteractionResponse = async (
  db: PrismaClientLike,
  id: string,
): Promise<CustomerInteractionResponse> => {
  const customerInteraction = await db.customerInteraction.findUnique({
    where: {
      id,
    },
    select: customerInteractionSelect,
  });

  if (customerInteraction === null) {
    throw customerInteractionNotFoundError();
  }

  return serializeCustomerInteraction(customerInteraction);
};

const getCustomerInteractionForMutation = async (
  db: PrismaClientLike,
  id: string,
): Promise<CustomerInteractionMutationRecord | null> => {
  return db.customerInteraction.findUnique({
    where: {
      id,
    },
    select: customerInteractionMutationSelect,
  });
};

const sortedUniqueIds = (ids: string[]): string[] => [...new Set(ids)].sort();

const assertExpectedEventBookingLinks = (
  actualEventBookingIds: string[],
  expectedEventBookingIds: string[],
): void => {
  const actual = sortedUniqueIds(actualEventBookingIds);
  const expected = sortedUniqueIds(expectedEventBookingIds);
  if (
    actual.length !== expected.length ||
    actual.some((id, index) => id !== expected[index])
  ) {
    throw customerInteractionLinksChangedError();
  }
};

const lockAndReadEventBookingLinks = async (
  db: Prisma.TransactionClient,
  id: string,
): Promise<{ eventBookingIds: string[]; updatedAt: Date; ignored: boolean }> => {
  const locked = await db.$queryRaw<Array<{ id: string }>>`
    SELECT "id"
    FROM "CustomerInteraction"
    WHERE "id" = ${id}
    FOR UPDATE
  `;
  if (locked.length === 0) throw customerInteractionNotFoundError();

  const current = await db.customerInteraction.findUnique({
    where: { id },
    select: {
      updatedAt: true,
      ignored: true,
      eventBookings: { select: { id: true } },
    },
  });
  if (current === null) throw customerInteractionNotFoundError();
  return {
    eventBookingIds: current.eventBookings.map(eventBooking => eventBooking.id),
    updatedAt: current.updatedAt,
    ignored: current.ignored,
  };
};

const createVoiceNote = async (
  db: Prisma.TransactionClient,
  customerInteractionId: string,
  voiceNote: VoiceNoteInput,
): Promise<void> => {
  const file = await db.file.create({
    data: {
      gcsPath: voiceNote.gcsPath,
      extension: voiceNote.extension,
      originalName: voiceNote.originalName,
    },
    select: {
      id: true,
    },
  });

  await db.voiceNote.create({
    data: {
      customerInteractionId,
      fileId: file.id,
    },
  });
};

const updateVoiceNote = async (
  db: Prisma.TransactionClient,
  existingVoiceNote: NonNullable<CustomerInteractionMutationRecord["voiceNote"]>,
  voiceNote: VoiceNoteInput,
): Promise<void> => {
  await db.file.update({
    where: {
      id: existingVoiceNote.fileId,
    },
    data: {
      gcsPath: voiceNote.gcsPath,
      extension: voiceNote.extension,
      originalName: voiceNote.originalName,
    },
  });
};

const deleteVoiceNoteAndMaybeFile = async (
  db: Prisma.TransactionClient,
  existingVoiceNote: NonNullable<CustomerInteractionMutationRecord["voiceNote"]>,
): Promise<void> => {
  // Serialize cleanup with any concurrent call-record/payment/voice-note link
  // to this file. Their foreign keys take a key-share lock, so after this lock
  // is acquired the reference counts below cannot become stale before delete.
  await db.$queryRaw<Array<{ id: string }>>`
    SELECT "id"
    FROM "File"
    WHERE "id" = ${existingVoiceNote.fileId}
    FOR UPDATE
  `;

  await db.voiceNote.delete({
    where: {
      id: existingVoiceNote.id,
    },
  });

  const [remainingVoiceNotes, callRecords, payments] = await Promise.all([
    db.voiceNote.count({
      where: {
        fileId: existingVoiceNote.fileId,
      },
    }),
    db.callRecord.count({
      where: {
        fileId: existingVoiceNote.fileId,
      },
    }),
    db.payment.count({
      where: {
        paymentProofFileId: existingVoiceNote.fileId,
      },
    }),
  ]);

  if (remainingVoiceNotes === 0 && callRecords === 0 && payments === 0) {
    await db.file.delete({
      where: {
        id: existingVoiceNote.fileId,
      },
    });
  }
};

const deleteVoiceNoteOnly = async (
  db: Prisma.TransactionClient,
  existingVoiceNote: NonNullable<CustomerInteractionMutationRecord["voiceNote"]>,
): Promise<void> => {
  // Keep the File registration after detaching the voice note. Clients delete that
  // registered File separately; DELETE /files/:id is the authoritative reference check and
  // returns 409 while a call record, another voice note, or a payment proof still uses it.
  await db.voiceNote.delete({ where: { id: existingVoiceNote.id } });
};

export const createCustomerInteraction = async (
  data: CreateCustomerInteractionInput,
): Promise<CustomerInteractionResponse> => {
  await assertEventBookingsExist(prisma, data.eventBookingIds);
  const { eventBookingIds, voiceNote, ...customerInteractionData } = data;

  try {
    return await prisma.$transaction(async (tx) => {
      const customerInteraction = await tx.customerInteraction.create({
        data: {
          ...customerInteractionData,
          eventBookings: {
            connect: eventBookingIds.map((id) => ({ id })),
          },
        },
        select: {
          id: true,
        },
      });

      if (voiceNote !== undefined) {
        await createVoiceNote(tx, customerInteraction.id, voiceNote);
      }

      return getCustomerInteractionResponse(tx, customerInteraction.id);
    });
  } catch (error) {
    if (isForeignKeyError(error) || isMissingRecordError(error)) {
      throw (await findMissingEventBookingReferenceError(eventBookingIds)) ?? error;
    }

    return throwFileConflictError(error);
  }
};

export const getCustomerInteractionById = async (
  id: string,
): Promise<CustomerInteractionResponse> => {
  return getCustomerInteractionResponse(prisma, id);
};

export const listCustomerInteractions = async ({
  limit,
  cursor,
  eventBookingId,
  ignored,
  unlinkedOnly,
  occurredAtFrom,
  occurredAtBefore,
  phoneOnly,
  recordingGcsPath,
}: ListCustomerInteractionsInput): Promise<ListCustomerInteractionsResponse> => {
  if (eventBookingId !== null) {
    await assertEventBookingsExist(prisma, [eventBookingId]);
  }

  const whereConditions: Prisma.CustomerInteractionWhereInput[] = [];
  const cursorWhere = buildCreatedAtDescCursorWhere(cursor);

  if (cursorWhere !== undefined) {
    whereConditions.push(cursorWhere);
  }

  if (eventBookingId !== null) {
    whereConditions.push({
      eventBookings: {
        some: {
          id: eventBookingId,
        },
      },
    });
  }

  if (ignored !== null) {
    whereConditions.push({
      ignored,
    });
  }

  if (unlinkedOnly) {
    whereConditions.push({
      eventBookings: {
        none: {},
      },
    });
  }

  if (occurredAtFrom !== null || occurredAtBefore !== null) {
    whereConditions.push({
      occurredAt: {
        ...(occurredAtFrom !== null ? { gte: occurredAtFrom } : {}),
        ...(occurredAtBefore !== null ? { lt: occurredAtBefore } : {}),
      },
    });
  }

  if (phoneOnly) {
    whereConditions.push({
      interactionType: {
        in: ["PHONE_IN", "PHONE_OUT", "MISSED_CALL"],
      },
    });
  }

  if (recordingGcsPath !== null) {
    whereConditions.push({
      voiceNote: {
        is: {
          file: {
            is: {
              gcsPath: recordingGcsPath,
            },
          },
        },
      },
    });
  }

  const customerInteractions = await prisma.customerInteraction.findMany({
    where:
      whereConditions.length === 0
        ? undefined
        : whereConditions.length === 1
          ? whereConditions[0]
          : {
              AND: whereConditions,
            },
    orderBy: buildCreatedAtDescCursorOrderBy(),
    take: limit + 1,
    select: customerInteractionSelect,
  });

  return buildCursorPage({
    items: customerInteractions.map(serializeCustomerInteraction),
    limit,
    getCursor: getCreatedAtCursor,
  });
};

export const updateCustomerInteraction = async (
  id: string,
  data: UpdateCustomerInteractionInput,
): Promise<CustomerInteractionResponse> => {
  await assertEventBookingsExist(prisma, data.eventBookingIds);
  const {
    eventBookingIds,
    expectedEventBookingIds,
    expectedUpdatedAt,
    expectedRecordingFileId,
    expectedRecordingGcsPath,
    voiceNote,
    clearVoiceNote,
    ...customerInteractionData
  } = data;

  try {
    return await prisma.$transaction(async (tx) => {
      const current = await lockAndReadEventBookingLinks(tx, id);
      assertExpectedEventBookingLinks(current.eventBookingIds, expectedEventBookingIds);
      if (current.updatedAt.getTime() !== expectedUpdatedAt.getTime()) {
        throw customerInteractionChangedError();
      }
      if (current.ignored && eventBookingIds.length > 0) {
        throw ignoredCustomerInteractionLinkError();
      }

      const existingCustomerInteraction = await getCustomerInteractionForMutation(tx, id);
      if (existingCustomerInteraction === null) throw customerInteractionNotFoundError();
      if (expectedRecordingFileId !== undefined) {
        const currentRecordingFileId =
          existingCustomerInteraction.voiceNote?.fileId ?? null;
        const currentRecordingGcsPath =
          existingCustomerInteraction.voiceNote?.file.gcsPath ?? null;
        if (
          currentRecordingFileId !== expectedRecordingFileId ||
          currentRecordingGcsPath !== expectedRecordingGcsPath
        ) {
          throw customerInteractionRecordingChangedError();
        }
      }

      await tx.customerInteraction.update({
        where: {
          id,
        },
        data: {
          ...customerInteractionData,
          eventBookings: {
            set: eventBookingIds.map((eventBookingId) => ({ id: eventBookingId })),
          },
        },
        select: {
          id: true,
        },
      });

      if (clearVoiceNote && existingCustomerInteraction.voiceNote !== null) {
        await deleteVoiceNoteOnly(tx, existingCustomerInteraction.voiceNote);
      } else if (voiceNote !== undefined && voiceNote !== null) {
        if (existingCustomerInteraction.voiceNote === null) {
          await createVoiceNote(tx, id, voiceNote);
        } else {
          await updateVoiceNote(tx, existingCustomerInteraction.voiceNote, voiceNote);
        }
      }

      return getCustomerInteractionResponse(tx, id);
    });
  } catch (error) {
    if (isMissingRecordError(error) || isForeignKeyError(error)) {
      throw (
        (await findMissingInteractionLinkReferenceError(id, eventBookingIds)) ?? error
      );
    }

    return throwFileConflictError(error);
  }
};

export const updateCustomerInteractionIgnored = async (
  id: string,
  data: CustomerInteractionIgnoreInput,
): Promise<CustomerInteractionResponse> => {
  try {
    return await prisma.$transaction(async (tx) => {
      const current = await lockAndReadEventBookingLinks(tx, id);
      assertExpectedEventBookingLinks(
        current.eventBookingIds,
        data.expectedEventBookingIds,
      );
      if (current.updatedAt.getTime() !== data.expectedUpdatedAt.getTime()) {
        throw customerInteractionChangedError();
      }
      if (data.ignored && current.eventBookingIds.length > 0) {
        throw new HttpError(
          409,
          "Cannot ignore a customer interaction linked to an event booking.",
        );
      }

      const customerInteraction = await tx.customerInteraction.update({
        where: { id },
        data: { ignored: data.ignored },
        select: customerInteractionSelect,
      });
      return serializeCustomerInteraction(customerInteraction);
    });
  } catch (error) {
    if (isMissingRecordError(error)) {
      throw customerInteractionNotFoundError();
    }

    throw error;
  }
};

export const associateCustomerInteractionEventBookings = async (
  id: string,
  data: CustomerInteractionEventBookingAssociationInput,
): Promise<CustomerInteractionResponse> => {
  try {
    return await prisma.$transaction(async tx => {
      const current = await lockAndReadEventBookingLinks(tx, id);
      assertExpectedEventBookingLinks(
        current.eventBookingIds,
        data.expectedEventBookingIds,
      );
      if (current.updatedAt.getTime() !== data.expectedUpdatedAt.getTime()) {
        throw customerInteractionChangedError();
      }
      if (current.ignored && data.eventBookingIds.length > 0) {
        throw ignoredCustomerInteractionLinkError();
      }
      await assertEventBookingsExist(tx, data.eventBookingIds);
      const customerInteraction = await tx.customerInteraction.update({
        where: {
          id,
        },
        data: {
          eventBookings: {
            connect: data.eventBookingIds.map((eventBookingId) => ({ id: eventBookingId })),
          },
        },
        select: customerInteractionSelect,
      });

      return serializeCustomerInteraction(customerInteraction);
    });
  } catch (error) {
    if (isMissingRecordError(error) || isForeignKeyError(error)) {
      throw (
        (await findMissingInteractionLinkReferenceError(id, data.eventBookingIds)) ?? error
      );
    }

    throw error;
  }
};

export const replaceCustomerInteractionEventBookings = async (
  id: string,
  data: CustomerInteractionEventBookingAssociationInput,
): Promise<CustomerInteractionResponse> => {
  try {
    return await prisma.$transaction(async tx => {
      const current = await lockAndReadEventBookingLinks(tx, id);
      assertExpectedEventBookingLinks(
        current.eventBookingIds,
        data.expectedEventBookingIds,
      );
      if (current.updatedAt.getTime() !== data.expectedUpdatedAt.getTime()) {
        throw customerInteractionChangedError();
      }
      if (current.ignored && data.eventBookingIds.length > 0) {
        throw ignoredCustomerInteractionLinkError();
      }
      await assertEventBookingsExist(tx, data.eventBookingIds);
      const customerInteraction = await tx.customerInteraction.update({
        where: { id },
        data: {
          eventBookings: {
            set: data.eventBookingIds.map(eventBookingId => ({ id: eventBookingId })),
          },
        },
        select: customerInteractionSelect,
      });
      return serializeCustomerInteraction(customerInteraction);
    });
  } catch (error) {
    if (isMissingRecordError(error) || isForeignKeyError(error)) {
      throw (
        (await findMissingInteractionLinkReferenceError(id, data.eventBookingIds)) ?? error
      );
    }
    throw error;
  }
};

export const deleteCustomerInteraction = async (id: string): Promise<void> => {
  try {
    await prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT "id"
        FROM "CustomerInteraction"
        WHERE "id" = ${id}
        FOR UPDATE
      `;
      if (locked.length === 0) throw customerInteractionNotFoundError();

      const existingCustomerInteraction = await getCustomerInteractionForMutation(tx, id);
      if (existingCustomerInteraction === null) throw customerInteractionNotFoundError();

      if (existingCustomerInteraction.voiceNote !== null) {
        await deleteVoiceNoteAndMaybeFile(tx, existingCustomerInteraction.voiceNote);
      }

      await tx.customerInteraction.delete({
        where: {
          id,
        },
      });
    });
  } catch (error) {
    if (isMissingRecordError(error)) {
      throw customerInteractionNotFoundError();
    }

    if (isForeignKeyError(error)) {
      throw new HttpError(
        409,
        "Cannot delete customer interaction while followups or call records reference it.",
      );
    }

    throw error;
  }
};
