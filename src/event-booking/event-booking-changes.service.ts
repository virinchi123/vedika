import { HttpError } from "../auth/http-error.js";
import { saveEventDocuments, type EventDocumentChanges } from "../file/event-documents.js";
import { ensureNextFollowup, setNextFollowup } from "../followup/next-followup.js";
import { getStoredFile, prepareDeletion } from "../stored-file/stored-file.service.js";
import { lockEventBookingForSave } from "./event-booking-lock.js";
import { updateLockedEventBooking, type EventBookingUpdate } from "./event-booking-update.js";
import { getEventBookingById, type EventBookingDetailResponse } from "./event-booking.service.js";
import { saveWithServiceProviders } from "./event-service-providers.js";
import { assertTimesAllowed } from "./event-time-rules.js";

export type EventBookingChanges = EventBookingUpdate & {
  // The event's updatedAt when these changes were begun.
  baseUpdatedAt: Date;
  // A day, as YYYY-MM-DD.
  nextFollowupDate?: string;
  documents: Omit<EventDocumentChanges, "rename"> & { rename: { gcsPath: string; originalName: string }[] };
};

/** Saves all of these changes or none of them. */
export const changeEventBooking = async (
  id: string,
  { baseUpdatedAt, nextFollowupDate, documents, ...update }: EventBookingChanges,
  { mayChangeTimes }: { mayChangeTimes: boolean },
): Promise<EventBookingDetailResponse> => {
  // Before the transaction, which has a time limit and holds locks.
  const [uploads, rename, deletions] = await Promise.all([
    Promise.all(documents.add.map(({ gcsPath }) => getStoredFile(gcsPath))),
    Promise.all(
      documents.rename.map(async (document) => ({ ...document, stored: await getStoredFile(document.gcsPath) })),
    ),
    Promise.all(documents.removePaths.map(prepareDeletion)),
  ]);
  const missingDocument = documents.add.find((_document, index) => uploads[index] === null);

  const eventBooking = await saveWithServiceProviders(update.serviceProviderIds ?? [], async (tx) => {
    const current = await lockEventBookingForSave(tx, id);

    if (current.updatedAt.getTime() !== baseUpdatedAt.getTime()) {
      throw new HttpError(409, "Someone else has changed this event. Check it and save again.", "EVENT_CHANGED");
    }

    if (missingDocument !== undefined) {
      throw new HttpError(
        400,
        `${missingDocument.originalName} hasn't been uploaded. Add it again.`,
        "DOCUMENT_NOT_UPLOADED",
      );
    }

    assertTimesAllowed(current, update.details, mayChangeTimes);
    await updateLockedEventBooking(tx, id, current, update);

    if (nextFollowupDate === undefined) {
      await ensureNextFollowup(tx, id);
    } else {
      await setNextFollowup(tx, id, nextFollowupDate);
    }

    await saveEventDocuments(tx, id, { ...documents, rename });

    return getEventBookingById(id, tx);
  });

  // The event is saved, so a failure, which is logged there, doesn't matter: a removed document isn't listed any more.
  await Promise.allSettled(deletions.map((deleteFile) => deleteFile()));

  return eventBooking;
};
