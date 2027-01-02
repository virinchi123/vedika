import type { EventMatchWindow } from "../generated/prisma/enums.js";
import { addDays, addMonths, getDayInIndia, getEndOfDayInIndia, getStartOfDayInIndia } from "../lib/day-in-india.js";

const windowLengths: Record<EventMatchWindow, { days: number } | { months: number }> = {
  ONE_WEEK: { days: 7 },
  TWO_WEEKS: { days: 14 },
  ONE_MONTH: { months: 1 },
  THREE_MONTHS: { months: 3 },
  SIX_MONTHS: { months: 6 },
  ONE_YEAR: { months: 12 },
};

const moveDay = (day: string, window: EventMatchWindow, direction: 1 | -1): string => {
  const length = windowLengths[window];

  return "days" in length ? addDays(day, direction * length.days) : addMonths(day, direction * length.months);
};

/** From the start of the first day of the window around a call until just before the day after its last one. */
export const windowDays = (callAt: Date, window: EventMatchWindow): { from: Date; before: Date } => {
  const callDay = getDayInIndia(callAt);

  return {
    from: getStartOfDayInIndia(moveDay(callDay, window, -1)),
    before: getEndOfDayInIndia(moveDay(callDay, window, 1)),
  };
};
