/** The start of a day in India. The error names `name`, not the value. */
export const parseDayInIndia = (name: string, value: string): Date => {
  const startInUtc = new Date(`${value}T00:00:00Z`);

  // A day such as 2026-02-30 becomes one in March.
  if (Number.isNaN(startInUtc.getTime()) || startInUtc.toISOString().slice(0, 10) !== value) {
    throw new Error(`${name} must be a day that exists, written as YYYY-MM-DD.`);
  }

  return new Date(`${value}T00:00:00+05:30`);
};

/** The day that it is in India at this time, as YYYY-MM-DD. */
export const getDayInIndia = (time: Date): string =>
  new Date(time.getTime() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);
