import { Router, type RequestHandler } from "express";

import { requirePermission } from "../access/require-permission.js";
import { requireAuth } from "../auth/auth.middleware.js";
import { requireGoogleCaller } from "../auth/google-identity.middleware.js";
import { HttpError } from "../auth/http-error.js";
import { appConfig } from "../config/app.js";
import { asyncHandler } from "../lib/async-handler.js";
import { fetchRecordings, getRegularRange } from "./fetch-recordings.js";
import { PlivoRecordingSource } from "./plivo-source.js";
import type { RecordingSource } from "./recording-source.js";
import { GoogleRecordingStore, type RecordingStore } from "./recording-store.js";

type RecordingFetch = { source: RecordingSource; store: RecordingStore; fetchFrom: Date };

const notSetUpMessage = "Fetching from Plivo isn't set up.";
// The server stops a request after 300 seconds, and the app waits 30.
const scheduledTimeLimitMs = 240_000;
const byHandTimeLimitMs = 20_000;

const createRecordingFetch = (): RecordingFetch | null => {
  const { plivo } = appConfig;

  return plivo === null
    ? null
    : { source: new PlivoRecordingSource(plivo), store: new GoogleRecordingStore(), fetchFrom: plivo.fetchFrom };
};

let recordingFetch = createRecordingFetch();

export const setRecordingFetchForTesting = (input: RecordingFetch): void => {
  if (process.env.NODE_ENV !== "test") {
    throw new Error("The recording fetch can only be replaced with NODE_ENV=test.");
  }

  recordingFetch = input;
};

export const resetRecordingFetchForTesting = (): void => {
  recordingFetch = createRecordingFetch();
};

const answerWithFetch = (timeLimitMs: number): RequestHandler =>
  asyncHandler(async (_request, response) => {
    if (recordingFetch === null) {
      throw new HttpError(503, notSetUpMessage);
    }

    const { source, store, fetchFrom } = recordingFetch;
    const result = await fetchRecordings({
      source,
      store,
      range: getRegularRange(new Date(), fetchFrom),
      signal: AbortSignal.timeout(timeLimitMs),
    });
    response.status(200).json({ fetch: result });
  });

/** Shares its path with other routers, so each route has its own guards and there are none for all of them. */
export const recordingFetchRouter = Router();

recordingFetchRouter.post(
  "/events/fetch-due",
  requireGoogleCaller({
    name: "Cloud Scheduler",
    notConfiguredMessage: notSetUpMessage,
    getCaller: () => ({
      audience: appConfig.recordingFetchAudience,
      serviceAccountEmail: appConfig.recordingFetchServiceAccountEmail,
    }),
  }),
  answerWithFetch(scheduledTimeLimitMs),
);

recordingFetchRouter.post(
  "/fetches",
  requireAuth,
  requirePermission("business.write"),
  answerWithFetch(byHandTimeLimitMs),
);
