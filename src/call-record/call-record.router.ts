import { Router, type RequestHandler } from "express";
import { performance } from "node:perf_hooks";

import { requireGoogleCaller } from "../auth/google-identity.middleware.js";
import { appConfig } from "../config/app.js";
import { createCrudRouter } from "../lib/crud-router.js";
import { asyncHandler } from "../lib/async-handler.js";
import { recordingFetchRouter } from "../recording-fetch/recording-fetch.router.js";
import {
  getCallRecordById,
  importFinalizedCallRecord,
  listCallRecords,
  syncImportedCallRecords,
} from "./call-record.service.js";
import { parseStorageFinalizedEvent } from "./call-record-event.validation.js";
import { getCallRecordingObjectLogId } from "./call-recording-log.js";
import {
  parseCallRecordId,
  parseListCallRecordsInput,
  parseCallRecordSyncInput,
} from "./call-record.validation.js";

const authenticatedCallRecordRouter = createCrudRouter({
  list: {
    responseKey: "callRecords",
    parseInput: parseListCallRecordsInput,
    handler: listCallRecords,
  },
  getById: {
    responseKey: "callRecord",
    parseId: parseCallRecordId,
    handler: getCallRecordById,
  },
});

const requireEventarcCaller = requireGoogleCaller({
  name: "Eventarc",
  notConfiguredMessage: "Call-record Eventarc ingestion is not configured.",
  getCaller: () => ({
    audience: appConfig.callRecordEventarcAudience,
    serviceAccountEmail: appConfig.callRecordEventarcServiceAccountEmail,
  }),
});

const requireTimedEventarcCaller: RequestHandler = (request, response, next) => {
  const startedAt = performance.now();
  response.locals.callRecordEventarcStartedAt = startedAt;
  void requireEventarcCaller(request, response, (error?: unknown) => {
    response.locals.callRecordEventarcAuthDurationMs = performance.now() - startedAt;
    next(error);
  });
};

export const callRecordRouter = Router();

callRecordRouter.post(
  "/events/storage-finalized",
  requireTimedEventarcCaller,
  asyncHandler(async (request, response) => {
    const parsingStartedAt = performance.now();
    const object = parseStorageFinalizedEvent(request.header("ce-type"), request.body);
    const parsingDurationMs = performance.now() - parsingStartedAt;
    const startedAt =
      typeof response.locals.callRecordEventarcStartedAt === "number"
        ? response.locals.callRecordEventarcStartedAt
        : parsingStartedAt;
    const authDurationMs =
      typeof response.locals.callRecordEventarcAuthDurationMs === "number"
        ? response.locals.callRecordEventarcAuthDurationMs
        : 0;
    const eventId = request.header("ce-id") ?? null;

    if (object === null) {
      console.info(
        "[call-records/eventarc] finalized object ignored",
        JSON.stringify({
          eventId,
          timings: {
            totalMs: Math.round((performance.now() - startedAt) * 10) / 10,
            authMs: Math.round(authDurationMs * 10) / 10,
            eventParsingMs: Math.round(parsingDurationMs * 10) / 10,
            importMs: 0,
          },
        }),
      );
      response.status(204).send();
      return;
    }

    const importStartedAt = performance.now();
    const outcome = await importFinalizedCallRecord(object);
    const importDurationMs = performance.now() - importStartedAt;
    console.info(
      "[call-records/eventarc] finalized object processed",
      JSON.stringify({
        eventId,
        objectId: getCallRecordingObjectLogId(object.path),
        result: outcome.result,
        timings: {
          totalMs: Math.round((performance.now() - startedAt) * 10) / 10,
          authMs: Math.round(authDurationMs * 10) / 10,
          eventParsingMs: Math.round(parsingDurationMs * 10) / 10,
          importMs: Math.round(importDurationMs * 10) / 10,
          import: outcome.timings,
        },
      }),
    );
    response.status(204).send();
  }),
);

callRecordRouter.use(recordingFetchRouter);
callRecordRouter.use(authenticatedCallRecordRouter);

authenticatedCallRecordRouter.post(
  "/sync",
  asyncHandler(async (request, response) => {
    const startedAt = Date.now();
    const result = await syncImportedCallRecords(parseCallRecordSyncInput(request.body));
    response.once("finish", () => {
      console.info("[call-records/sync] response sent", {
        status: response.statusCode,
        durationMs: Date.now() - startedAt,
        result,
      });
    });
    response.status(200).json(result);
  }),
);
