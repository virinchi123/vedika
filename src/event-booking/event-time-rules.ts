import { HttpError } from "../auth/http-error.js";

type EventTimes = { bookingStart: Date; bookingEnd: Date };

export const assertEndsAfterStart = ({ bookingStart, bookingEnd }: EventTimes): void => {
  if (bookingEnd <= bookingStart) {
    throw new HttpError(400, "The booking end must be after the start.");
  }
};

const haveTimesChanged = (stored: EventTimes, { bookingStart, bookingEnd }: Partial<EventTimes>): boolean =>
  (bookingStart !== undefined && bookingStart.getTime() !== stored.bookingStart.getTime()) ||
  (bookingEnd !== undefined && bookingEnd.getTime() !== stored.bookingEnd.getTime());

// Sending the stored times back isn't a change, because older apps always send them.
export const assertTimesAllowed = (stored: EventTimes, next: Partial<EventTimes>, mayChangeTimes: boolean): void => {
  // An older event whose times are in the wrong order stays editable.
  if (!haveTimesChanged(stored, next)) {
    return;
  }

  if (!mayChangeTimes) {
    throw new HttpError(403, "Only an Admin can change the booking start and end.");
  }

  const { bookingStart = stored.bookingStart, bookingEnd = stored.bookingEnd } = next;
  assertEndsAfterStart({ bookingStart, bookingEnd });
};
