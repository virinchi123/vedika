/** The start of a day in India. The error names `name`, not the value. */
export const parseDayInIndia = (name: string, value: string): Date => {
  const startInUtc = new Date(`${value}T00:00:00Z`);

  // A day such as 2026-02-30 becomes one in March.
  if (Number.isNaN(startInUtc.getTime()) || startInUtc.toISOString().slice(0, 10) !== value) {
    throw new Error(`${name} must be a day that exists, written as YYYY-MM-DD.`);
  }

  return new Date(`${value}T00:00:00+05:30`);
};

/** The day and time that it is in India at this time, as YYYY-MM-DD HH:MM. */
export const getDayAndTimeInIndia = (time: Date): string =>
  new Date(time.getTime() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 16).replace("T", " ");

/** The day that it is in India at this time, as YYYY-MM-DD. */
export const getDayInIndia = (time: Date): string => getDayAndTimeInIndia(time).slice(0, 10);

/** The day this many days later, or earlier when the number is negative. Both are YYYY-MM-DD. */
export const addDays = (day: string, days: number): string => {
  const date = new Date(day);
  date.setUTCDate(date.getUTCDate() + days);

  return date.toISOString().slice(0, 10);
};

/** The same day of the month this many months later or earlier, or the last day of a month that is too short. */
export const addMonths = (day: string, months: number): string => {
  const date = new Date(day);
  const dayOfMonth = date.getUTCDate();
  date.setUTCMonth(date.getUTCMonth() + months);

  // 31 May less 3 months is counted as 3 March, so go back to the end of February.
  if (date.getUTCDate() !== dayOfMonth) {
    date.setUTCDate(0);
  }

  return date.toISOString().slice(0, 10);
};
