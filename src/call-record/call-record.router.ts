import { createCrudRouter } from "../lib/crud-router.js";
import { asyncHandler } from "../lib/async-handler.js";
import {
  getCallRecordById,
  listCallRecords,
  syncImportedCallRecords,
} from "./call-record.service.js";
import {
  parseCallRecordId,
  parseListCallRecordsInput,
  parseCallRecordSyncInput,
} from "./call-record.validation.js";

export const callRecordRouter = createCrudRouter({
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

callRecordRouter.post(
  "/sync",
  asyncHandler(async (request, response) => {
    const result = await syncImportedCallRecords(parseCallRecordSyncInput(request.body));
    response.status(200).json(result);
  }),
);
