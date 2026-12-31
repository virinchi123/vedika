import { HttpError } from "../auth/http-error.js";

type EventTimes = { bookingStart: Date; bookingEnd: Date };

const haveTimesChanged = (stored: EventTimes, { bookingStart, bookingEnd }: Partial<EventTimes>): boolean =>
  (bookingStart !== undefined && bookingStart.getTime() !== stored.bookingStart.getTime()) ||
  (bookingEnd !== undefined && bookingEnd.getTime() !== stored.bookingEnd.getTime());

// Sending the stored times back isn't a change, because older apps always send them.
export const assertTimesChangeAllowed = (
  stored: EventTimes,
  next: Partial<EventTimes>,
  mayChangeTimes: boolean,
): void => {
  if (!mayChangeTimes && haveTimesChanged(stored, next)) {
    throw new HttpError(403, "Only an Admin can change the booking start and end.");
  }
};

// Only for a change, so that an older event whose times are in the wrong order stays editable.
export const assertEndAfterStart = (stored: EventTimes, next: Partial<EventTimes>): void => {
  const { bookingStart = stored.bookingStart, bookingEnd = stored.bookingEnd } = next;

  if (haveTimesChanged(stored, next) && bookingEnd <= bookingStart) {
    throw new HttpError(400, "The booking end must be after the start.");
  }
};
