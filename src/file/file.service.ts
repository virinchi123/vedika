import { HttpError } from "../auth/http-error.js";
import { Prisma } from "../generated/prisma/client.js";
import { prisma } from "../lib/prisma.js";
import { findUniqueConstraintMessage } from "../lib/prisma-errors.js";
import {
  buildCreatedAtDescCursorOrderBy,
  buildCreatedAtDescCursorWhere,
  buildCursorPage,
  getCreatedAtCursor,
  type CreatedAtCursor,
  type CursorListResult,
  type CursorPageParams,
} from "../lib/listing.js";

const fileConflictMessages = {
  gcsPath: "A file with that gcsPath already exists.",
} as const;

const eventBookingNotFoundError = () => new HttpError(404, "Event booking not found.");
const fileConflictError = () => new HttpError(409, "A file with that gcsPath already exists.");
const fileNotFoundError = () => new HttpError(404, "File not found.");
const fileInUseError = () => new HttpError(
  409,
  "Cannot delete a file while it is used by a voice note, call record, payment proof, or service invoice.",
);
const retiredFileDeleteError = () => new HttpError(
  409,
  "Cannot delete a retired file cleanup record; mark its object cleanup complete instead.",
);
const fileRetirementNotFoundError = () => new HttpError(404, "File retirement not found.");

export type CreateFileInput = {
  gcsPath: string;
  extension: string;
  originalName: string | null;
  eventBookingId: string;
};

export type FileResponse = {
  id: string;
  gcsPath: string;
  extension: string;
  originalName: string | null;
  eventBookingId: string | null;
  createdAt: Date;
  updatedAt: Date;
};
export type FileListCursor = CreatedAtCursor;
export type ListFilesInput = CursorPageParams<FileListCursor> & { eventBookingId: string | null };
export type ListFilesResponse = CursorListResult<FileResponse>;
export type FileRetirementResponse = FileResponse & {
  retiredAt: Date;
  retirementReason: string;
  retiredFromServiceId: string;
  retirementCompletedAt: Date | null;
};
export type FileRetirementCursor = { retiredAt: Date; id: string };
export type ListFileRetirementsInput = CursorPageParams<FileRetirementCursor> & {
  status: "PENDING" | "COMPLETED" | "ALL";
};
export type ListFileRetirementsResponse = CursorListResult<FileRetirementResponse>;

const hasEventBooking = async (eventBookingId: string): Promise<boolean> => {
  const eventBooking = await prisma.eventBooking.findUnique({
    where: {
      id: eventBookingId,
    },
    select: {
      id: true,
    },
  });

  return eventBooking !== null;
};

const assertEventBookingExists = async (eventBookingId: string): Promise<void> => {
  if (!(await hasEventBooking(eventBookingId))) {
    throw eventBookingNotFoundError();
  }
};

const hasFileWithGcsPath = async (gcsPath: string): Promise<boolean> => {
  const file = await prisma.file.findUnique({
    where: {
      gcsPath,
    },
    select: {
      id: true,
    },
  });

  return file !== null;
};

const assertGcsPathAvailable = async (gcsPath: string): Promise<void> => {
  if (await hasFileWithGcsPath(gcsPath)) {
    throw fileConflictError();
  }
};

export const createFile = async (data: CreateFileInput): Promise<FileResponse> => {
  await assertEventBookingExists(data.eventBookingId);
  await assertGcsPathAvailable(data.gcsPath);

  const id = crypto.randomUUID();
  const createdAt = new Date();

  try {
    await prisma.$executeRaw`
      INSERT INTO "File" (
        "id",
        "gcsPath",
        "extension",
        "originalName",
        "eventBookingId",
        "createdAt",
        "updatedAt"
      )
      VALUES (
        ${id},
        ${data.gcsPath},
        ${data.extension},
        ${data.originalName},
        ${data.eventBookingId},
        ${createdAt},
        ${createdAt}
      )
    `;
  } catch (error) {
    const conflictMessage = findUniqueConstraintMessage(error, fileConflictMessages);

    if (conflictMessage !== null || (await hasFileWithGcsPath(data.gcsPath))) {
      throw fileConflictError();
    }

    if (!(await hasEventBooking(data.eventBookingId))) {
      throw eventBookingNotFoundError();
    }

    throw error;
  }

  return {
    id,
    gcsPath: data.gcsPath,
    extension: data.extension,
    originalName: data.originalName,
    eventBookingId: data.eventBookingId,
    createdAt,
    updatedAt: createdAt,
  };
};

export const listFiles = async ({ limit, cursor, eventBookingId }: ListFilesInput): Promise<ListFilesResponse> => {
  const files = await prisma.file.findMany({
    where: {
      retiredAt: null,
      ...(buildCreatedAtDescCursorWhere(cursor) ?? {}),
      ...(eventBookingId === null ? {} : { eventBookingId }),
    },
    orderBy: buildCreatedAtDescCursorOrderBy(),
    take: limit + 1,
    select: {
      id: true, gcsPath: true, extension: true, originalName: true,
      eventBookingId: true, createdAt: true, updatedAt: true,
    },
  });
  return buildCursorPage({ items: files, limit, getCursor: getCreatedAtCursor });
};

const fileRetirementSelect = {
  id: true,
  gcsPath: true,
  extension: true,
  originalName: true,
  eventBookingId: true,
  createdAt: true,
  updatedAt: true,
  retiredAt: true,
  retirementReason: true,
  retiredFromServiceId: true,
  retirementCompletedAt: true,
} satisfies Prisma.FileSelect;

const serializeFileRetirement = (file: {
  id: string;
  gcsPath: string;
  extension: string;
  originalName: string | null;
  eventBookingId: string | null;
  createdAt: Date;
  updatedAt: Date;
  retiredAt: Date | null;
  retirementReason: string | null;
  retiredFromServiceId: string | null;
  retirementCompletedAt: Date | null;
}): FileRetirementResponse => {
  if (
    file.retiredAt === null ||
    file.retirementReason === null ||
    file.retiredFromServiceId === null
  ) {
    throw new Error("Active File row cannot be serialized as a retirement.");
  }
  return {
    ...file,
    retiredAt: file.retiredAt,
    retirementReason: file.retirementReason,
    retiredFromServiceId: file.retiredFromServiceId,
  };
};

export const listFileRetirements = async ({
  limit,
  cursor,
  status,
}: ListFileRetirementsInput): Promise<ListFileRetirementsResponse> => {
  const files = await prisma.file.findMany({
    where: {
      retiredAt: { not: null },
      ...(status === "PENDING"
        ? { retirementCompletedAt: null }
        : status === "COMPLETED"
          ? { retirementCompletedAt: { not: null } }
          : {}),
      ...(cursor === null
        ? {}
        : {
            OR: [
              { retiredAt: { lt: cursor.retiredAt } },
              { retiredAt: cursor.retiredAt, id: { lt: cursor.id } },
            ],
          }),
    },
    orderBy: [{ retiredAt: "desc" }, { id: "desc" }],
    take: limit + 1,
    select: fileRetirementSelect,
  });
  return buildCursorPage({
    items: files.map(serializeFileRetirement),
    limit,
    getCursor: (file) => ({ retiredAt: file.retiredAt, id: file.id }),
  });
};

export const completeFileRetirement = async (
  id: string,
): Promise<FileRetirementResponse> => {
  return prisma.$transaction(async (tx) => {
    const current = await tx.file.findUnique({
      where: { id },
      select: fileRetirementSelect,
    });
    if (current?.retiredAt === null || current?.retiredAt === undefined) {
      throw fileRetirementNotFoundError();
    }
    if (current.retirementCompletedAt !== null) {
      return serializeFileRetirement(current);
    }
    const completedAt = new Date(
      Math.max(Date.now(), current.retiredAt.getTime()),
    );
    const result = await tx.file.updateMany({
      where: { id, retiredAt: { not: null }, retirementCompletedAt: null },
      data: { retirementCompletedAt: completedAt },
    });
    if (result.count === 0) {
      const completed = await tx.file.findUnique({
        where: { id },
        select: fileRetirementSelect,
      });
      if (completed?.retiredAt === null || completed?.retiredAt === undefined) {
        throw fileRetirementNotFoundError();
      }
      return serializeFileRetirement(completed);
    }
    return serializeFileRetirement(await tx.file.findUniqueOrThrow({
      where: { id },
      select: fileRetirementSelect,
    }));
  });
};

export const deleteFile = async (id: string): Promise<void> => {
  try {
    // The database RESTRICT constraints are the authority here. A separate
    // count-then-delete check has a race in which a new reference can be added
    // between the count and the delete.
    await prisma.$transaction(async (tx) => {
      const deleted = await tx.file.deleteMany({ where: { id, retiredAt: null } });
      if (deleted.count > 0) return;
      const existing = await tx.file.findUnique({
        where: { id },
        select: { retiredAt: true },
      });
      if (existing === null) throw fileNotFoundError();
      throw retiredFileDeleteError();
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError) {
      if (error.code === "P2025") {
        throw fileNotFoundError();
      }

      if (error.code === "P2003") {
        throw fileInUseError();
      }
    }

    throw error;
  }
};
