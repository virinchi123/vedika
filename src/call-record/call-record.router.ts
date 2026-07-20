import { createCrudRouter } from "../lib/crud-router.js";
import { asyncHandler } from "../lib/async-handler.js";
import {
  associateCallRecordCustomerInteraction,
  claimCallRecordCustomerInteraction,
  getCallRecordById,
  listCallRecords,
  syncImportedCallRecords,
} from "./call-record.service.js";
import {
  parseCallRecordCustomerInteractionAssociationInput,
  parseCallRecordCustomerInteractionClaimInput,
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

callRecordRouter.patch(
  "/:id/customer-interaction",
  asyncHandler(async (request, response) => {
    const callRecord = await associateCallRecordCustomerInteraction(
      parseCallRecordId(request.params.id),
      parseCallRecordCustomerInteractionAssociationInput(request.body),
    );
    response.status(200).json({ callRecord });
  }),
);

callRecordRouter.post(
  "/:id/customer-interaction",
  asyncHandler(async (request, response) => {
    const result = await claimCallRecordCustomerInteraction(
      parseCallRecordId(request.params.id),
      parseCallRecordCustomerInteractionClaimInput(request.body),
    );
    response.status(200).json(result);
  }),
);
