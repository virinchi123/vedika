import type {
  CustomerInteractionGetPayload,
  CustomerInteractionSelect,
} from "../generated/prisma/models/CustomerInteraction.js";
import { Prisma } from "../generated/prisma/client.js";
import type { CustomerInteractionType } from "../generated/prisma/enums.js";
import { HttpError } from "../auth/http-error.js";
import { eventBookingNotFoundError } from "../event-booking/event-booking-lock.js";
import {
  buildOccurredAtDescCursorOrderBy,
  buildOccurredAtDescCursorWhere,
  buildCursorPage,
  getOccurredAtCursor,
  type CursorListResult,
  type CursorPageParams,
  type OccurredAtCursor,
} from "../lib/listing.js";
import { findUniqueConstraintMessage } from "../lib/prisma-errors.js";
import { prisma } from "../lib/prisma.js";
import { callEventSelect, stateWhere, type CallEvent, type CallState } from "./call-list.js";
import {
  assertCanBeIgnored,
  customerInteractionNotFoundError,
  holdEventBookings,
  linkEvent,
  lockInteraction,
  replaceEvents,
  unlinkEvents,
} from "./event-link.js";

const customerInteractionSelect = {
  id: true,
  createdAt: true,
  updatedAt: true,
  interactionType: true,
  occurredAt: true,
  ignoredOn: true,
  voiceNote: {
    select: {
      id: true,
      file: {
        select: {
          gcsPath: true,
        },
      },
    },
  },
  callRecord: {
    select: {
      callerNumber: true,
      receiverNumber: true,
      durationMs: true,
      file: {
        select: {
          gcsPath: true,
        },
      },
    },
  },
  eventBookings: {
    select: {
      id: true,
    },
    orderBy: {
      id: "asc",
    },
  },
} satisfies CustomerInteractionSelect;

const taggedCallSelect = {
  ...customerInteractionSelect,
  eventBookings: {
    select: callEventSelect,
    orderBy: [{ bookingStart: "asc" }, { id: "asc" }],
  },
} satisfies CustomerInteractionSelect;

const customerInteractionMutationSelect = {
  id: true,
  interactionType: true,
  voiceNote: {
    select: {
      id: true,
      fileId: true,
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
  eventBookingIds?: string[]; // Left out: the interaction keeps its events.
  voiceNote?: VoiceNoteInput | null;
  clearVoiceNote: boolean;
};

export type CustomerInteractionIgnoreInput = {
  ignored: boolean;
};

export type CustomerInteractionEventBookingReplacementInput = {
  eventBookingIds: string[];
};

export type CustomerInteractionResponse = Omit<
  CustomerInteractionRecord,
  "callRecord" | "eventBookings" | "ignoredOn" | "voiceNote"
> & {
  callerNumber: string | null;
  receiverNumber: string | null;
  eventBookingIds: string[];
  gcsPath: string | null;
  ignoredOn: string | null;
  recordingDurationMs: number | null;
  voiceNoteGcsPath: string | null;
  voiceNoteId: string | null;
};

export type CustomerInteractionListCursor = OccurredAtCursor;
export type ListCustomerInteractionsInput = CursorPageParams<CustomerInteractionListCursor> & {
  eventBookingId: string | null;
  fromDate: Date | null;
  ignored: boolean | null;
  state: CallState | null;
  toDate: Date | null;
  unlinkedOnly: boolean;
};
/** Only the calls of the state "tagged" have events. */
export type ListedCustomerInteraction = CustomerInteractionResponse & { events?: CallEvent[] };
export type ListCustomerInteractionsResponse = CursorListResult<ListedCustomerInteraction>;

type PrismaClientLike = Prisma.TransactionClient | typeof prisma;

const fileConflictMessages = {
  gcsPath: "A file with that gcsPath already exists.",
} as const;

const clearVoiceNoteRequiredError = () =>
  new HttpError(
    400,
    "clearVoiceNote must be true when changing a walk-in with a voice note away from WALK_IN.",
  );

const indiaUtcOffsetMilliseconds = 5.5 * 60 * 60 * 1_000;

// CustomerInteraction.ignoredOn is a PostgreSQL TIMESTAMP without timezone. Its UTC
// date components intentionally hold the Asia/Kolkata wall-clock time.
const getCurrentIndiaTimestamp = (): Date => new Date(Date.now() + indiaUtcOffsetMilliseconds);

const formatIndiaTimestamp = (value: Date): string =>
  `${value.toISOString().slice(0, -1)}+05:30`;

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

const serializeCustomerInteraction = (
  customerInteraction: CustomerInteractionRecord,
): CustomerInteractionResponse => {
  const { callRecord, eventBookings, ignoredOn, voiceNote, ...customerInteractionData } =
    customerInteraction;

  return {
    ...customerInteractionData,
    eventBookingIds: eventBookings.map((eventBooking) => eventBooking.id),
    callerNumber: callRecord?.callerNumber ?? null,
    receiverNumber: callRecord?.receiverNumber ?? null,
    gcsPath: callRecord?.file?.gcsPath ?? null,
    ignoredOn: ignoredOn === null ? null : formatIndiaTimestamp(ignoredOn),
    recordingDurationMs: callRecord?.durationMs ?? null,
    // Not in gcsPath: older app versions read that as a call recording.
    voiceNoteGcsPath: voiceNote?.file.gcsPath ?? null,
    voiceNoteId: voiceNote?.id ?? null,
  };
};

const assertEventBookingExists = async (id: string): Promise<void> => {
  if ((await prisma.eventBooking.findUnique({ where: { id }, select: { id: true } })) === null) {
    throw eventBookingNotFoundError();
  }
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
  await db.voiceNote.delete({
    where: {
      id: existingVoiceNote.id,
    },
  });

  const [remainingVoiceNotes, callRecords] = await Promise.all([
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
  ]);

  if (remainingVoiceNotes === 0 && callRecords === 0) {
    await db.file.delete({
      where: {
        id: existingVoiceNote.fileId,
      },
    });
  }
};

export const createCustomerInteraction = async (
  data: CreateCustomerInteractionInput,
): Promise<CustomerInteractionResponse> => {
  const { eventBookingIds, voiceNote, ...customerInteractionData } = data;

  try {
    return await prisma.$transaction(async (tx) => {
      const { id } = await tx.customerInteraction.create({
        data: customerInteractionData,
        select: {
          id: true,
        },
      });

      await replaceEvents(tx, await lockInteraction(tx, id), eventBookingIds);

      if (voiceNote !== undefined) {
        await createVoiceNote(tx, id, voiceNote);
      }

      return getCustomerInteractionResponse(tx, id);
    });
  } catch (error) {
    return throwFileConflictError(error);
  }
};

export const getCustomerInteractionById = async (
  id: string,
): Promise<CustomerInteractionResponse> => {
  return getCustomerInteractionResponse(prisma, id);
};

// In one snapshot, so that the events of each row fit the state that it was found by.
const findCustomerInteractions = (
  query: Pick<Prisma.CustomerInteractionFindManyArgs, "where" | "orderBy" | "take">,
  state: CallState | null,
): Promise<ListedCustomerInteraction[]> =>
  prisma.$transaction(
    async (tx) => {
      if (state !== "tagged") {
        const found = await tx.customerInteraction.findMany({ ...query, select: customerInteractionSelect });

        return found.map(serializeCustomerInteraction);
      }

      const calls = await tx.customerInteraction.findMany({ ...query, select: taggedCallSelect });

      return calls.map((call) => ({ ...serializeCustomerInteraction(call), events: call.eventBookings }));
    },
    { isolationLevel: "RepeatableRead" },
  );

export const listCustomerInteractions = async ({
  limit,
  cursor,
  eventBookingId,
  fromDate,
  ignored,
  state,
  toDate,
  unlinkedOnly,
}: ListCustomerInteractionsInput): Promise<ListCustomerInteractionsResponse> => {
  if (eventBookingId !== null) {
    await assertEventBookingExists(eventBookingId);
  }

  const whereConditions: Prisma.CustomerInteractionWhereInput[] = [];
  const cursorWhere = buildOccurredAtDescCursorWhere(cursor);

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

  if (fromDate !== null) {
    whereConditions.push({
      occurredAt: {
        gte: fromDate,
      },
    });
  }

  if (ignored !== null) {
    whereConditions.push({
      ignoredOn: ignored ? { not: null } : null,
    });
  }

  if (state !== null) {
    whereConditions.push(stateWhere(state));
  }

  if (toDate !== null) {
    whereConditions.push({
      occurredAt: {
        lt: toDate,
      },
    });
  }

  if (unlinkedOnly) {
    whereConditions.push({
      eventBookings: {
        none: {},
      },
    });
  }

  const customerInteractions = await findCustomerInteractions(
    {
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
    },
    state,
  );

  return buildCursorPage({
    items: customerInteractions,
    limit,
    getCursor: getOccurredAtCursor,
  });
};

export const updateCustomerInteraction = async (
  id: string,
  data: UpdateCustomerInteractionInput,
): Promise<CustomerInteractionResponse> => {
  const { eventBookingIds, voiceNote, clearVoiceNote, ...customerInteractionData } = data;

  try {
    return await prisma.$transaction(async (tx) => {
      const call = await lockInteraction(tx, id);
      const existingVoiceNote = (await getCustomerInteractionForMutation(tx, id))?.voiceNote ?? null;

      if (existingVoiceNote !== null && data.interactionType !== "WALK_IN" && !clearVoiceNote) {
        throw clearVoiceNoteRequiredError();
      }

      await tx.customerInteraction.update({
        where: {
          id,
        },
        data: customerInteractionData,
        select: {
          id: true,
        },
      });

      if (eventBookingIds !== undefined) {
        // Whether it is a missed call counts as this request leaves it.
        await replaceEvents(tx, { ...call, interactionType: data.interactionType }, eventBookingIds);
      }

      if (clearVoiceNote && existingVoiceNote !== null) {
        await deleteVoiceNoteAndMaybeFile(tx, existingVoiceNote);
      } else if (voiceNote !== undefined && voiceNote !== null) {
        if (existingVoiceNote === null) {
          await createVoiceNote(tx, id, voiceNote);
        } else {
          await updateVoiceNote(tx, existingVoiceNote, voiceNote);
        }
      }

      return getCustomerInteractionResponse(tx, id);
    });
  } catch (error) {
    return throwFileConflictError(error);
  }
};

export const updateCustomerInteractionIgnored = (
  id: string,
  data: CustomerInteractionIgnoreInput,
): Promise<CustomerInteractionResponse> =>
  prisma.$transaction(async (tx) => {
    const call = await lockInteraction(tx, id);

    if (data.ignored) {
      assertCanBeIgnored(call);
    }

    const customerInteraction = await tx.customerInteraction.update({
      where: {
        id,
      },
      data: {
        ignoredOn: data.ignored ? getCurrentIndiaTimestamp() : null,
      },
      select: customerInteractionSelect,
    });

    return serializeCustomerInteraction(customerInteraction);
  });

export const replaceCustomerInteractionEventBookings = (
  id: string,
  data: CustomerInteractionEventBookingReplacementInput,
): Promise<CustomerInteractionResponse> =>
  prisma.$transaction(async (tx) => {
    await replaceEvents(tx, await lockInteraction(tx, id), data.eventBookingIds);

    return getCustomerInteractionResponse(tx, id);
  });

export const tagCustomerInteraction = (id: string, eventBookingId: string): Promise<CustomerInteractionResponse> =>
  prisma.$transaction(async (tx) => {
    const call = await lockInteraction(tx, id);

    await holdEventBookings(tx, [eventBookingId]);
    await linkEvent(tx, call, eventBookingId);

    return getCustomerInteractionResponse(tx, id);
  });

export const untagCustomerInteraction = (id: string, eventBookingId: string): Promise<void> =>
  prisma.$transaction(async (tx) => unlinkEvents(tx, await lockInteraction(tx, id), [eventBookingId]));

export const deleteCustomerInteraction = async (id: string): Promise<void> => {
  const existingCustomerInteraction = await getCustomerInteractionForMutation(prisma, id);

  if (existingCustomerInteraction === null) {
    throw customerInteractionNotFoundError();
  }

  try {
    await prisma.$transaction(async (tx) => {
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

    throw error;
  }
};
