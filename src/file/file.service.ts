import { HttpError } from "../auth/http-error.js";
import { prisma } from "../lib/prisma.js";
import { findUniqueConstraintMessage } from "../lib/prisma-errors.js";
import { fileUseSelect, isDocumentOfEvent } from "./event-documents.js";

const fileConflictMessages = {
  gcsPath: "A file with that gcsPath already exists.",
} as const;

const eventBookingNotFoundError = () => new HttpError(404, "Event booking not found.");
const fileConflictError = () => new HttpError(409, "A file with that gcsPath already exists.");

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

// Null when the path is free. Refuses a path whose file isn't a document of this event.
const findRegisteredFile = async ({ gcsPath, eventBookingId }: CreateFileInput): Promise<FileResponse | null> => {
  const registered = await prisma.file.findUnique({
    where: {
      gcsPath,
    },
    select: {
      ...fileUseSelect,
      id: true,
      gcsPath: true,
      extension: true,
      originalName: true,
      createdAt: true,
      updatedAt: true,
    },
  });

  if (registered === null) {
    return null;
  }

  if (!isDocumentOfEvent(registered, eventBookingId)) {
    throw fileConflictError();
  }

  const { servicePackageId: _servicePackageId, _count, ...file } = registered;

  return file;
};

/** A path that is already registered for the same event gives the file that is there, unchanged. */
export const createFile = async (data: CreateFileInput): Promise<{ file: FileResponse; isNew: boolean }> => {
  await assertEventBookingExists(data.eventBookingId);

  const registeredFile = await findRegisteredFile(data);

  if (registeredFile !== null) {
    return { file: registeredFile, isNew: false };
  }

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
    // The same path may have been registered since the check above.
    const fileRegisteredMeanwhile = await findRegisteredFile(data);

    if (fileRegisteredMeanwhile !== null) {
      return { file: fileRegisteredMeanwhile, isNew: false };
    }

    if (findUniqueConstraintMessage(error, fileConflictMessages) !== null) {
      throw fileConflictError();
    }

    if (!(await hasEventBooking(data.eventBookingId))) {
      throw eventBookingNotFoundError();
    }

    throw error;
  }

  return {
    file: {
      id,
      gcsPath: data.gcsPath,
      extension: data.extension,
      originalName: data.originalName,
      eventBookingId: data.eventBookingId,
      createdAt,
      updatedAt: createdAt,
    },
    isNew: true,
  };
};
