import { performance } from "node:perf_hooks";

type TimingMetric = {
  count: number;
  totalMs: number;
  maxMs: number;
};

export type SyncTimings = {
  storageWait: TimingMetric;
  parsing: TimingMetric;
  classification: TimingMetric;
  callRecordLookup: TimingMetric;
  fileLookup: TimingMetric;
  transaction: TimingMetric;
  customerInteractionInsert: TimingMetric;
  fileInsert: TimingMetric;
  callRecordInsert: TimingMetric;
  objectHandling: TimingMetric;
};

type TimingName = keyof SyncTimings;

export type CallRecordImportTimingSummary = Record<
  TimingName,
  TimingMetric & { averageMs: number }
>;

const createTimingMetric = (): TimingMetric => ({ count: 0, totalMs: 0, maxMs: 0 });

export const createSyncTimings = (): SyncTimings => ({
  storageWait: createTimingMetric(),
  parsing: createTimingMetric(),
  classification: createTimingMetric(),
  callRecordLookup: createTimingMetric(),
  fileLookup: createTimingMetric(),
  transaction: createTimingMetric(),
  customerInteractionInsert: createTimingMetric(),
  fileInsert: createTimingMetric(),
  callRecordInsert: createTimingMetric(),
  objectHandling: createTimingMetric(),
});

export const recordTiming = (timings: SyncTimings, name: TimingName, durationMs: number): void => {
  const metric = timings[name];
  metric.count += 1;
  metric.totalMs += durationMs;
  metric.maxMs = Math.max(metric.maxMs, durationMs);
};

export const measure = async <T>(
  timings: SyncTimings,
  name: TimingName,
  operation: () => Promise<T>,
): Promise<T> => {
  const startedAt = performance.now();
  try {
    return await operation();
  } finally {
    recordTiming(timings, name, performance.now() - startedAt);
  }
};

export const roundMilliseconds = (value: number): number => Math.round(value * 10) / 10;

export const summarizeTimings = (timings: SyncTimings): CallRecordImportTimingSummary =>
  Object.fromEntries(
    Object.entries(timings).map(([name, metric]) => [
      name,
      {
        count: metric.count,
        totalMs: roundMilliseconds(metric.totalMs),
        averageMs: roundMilliseconds(metric.count === 0 ? 0 : metric.totalMs / metric.count),
        maxMs: roundMilliseconds(metric.maxMs),
      },
    ]),
  ) as CallRecordImportTimingSummary;

export const addTimings = (target: SyncTimings, source: SyncTimings): void => {
  for (const name of Object.keys(target) as TimingName[]) {
    target[name].count += source[name].count;
    target[name].totalMs += source[name].totalMs;
    target[name].maxMs = Math.max(target[name].maxMs, source[name].maxMs);
  }
};

export const combineTimings = (first: SyncTimings, second: SyncTimings): SyncTimings => {
  const combined = createSyncTimings();
  addTimings(combined, first);
  addTimings(combined, second);
  return combined;
};
