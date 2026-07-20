import type {
  CallRecordGetPayload,
  CallRecordSelect,
} from "../generated/prisma/models/CallRecord.js";
import type { CustomerInteractionResponse } from "../customer-interaction/customer-interaction.service.js";

/**
 * Shared API projection for call records.
 *
 * The nested File metadata is deliberately limited to the fields the client
 * needs to locate/play a recording and infer its incoming/outgoing path.
 */
export const callRecordSelect = {
  id: true,
  createdAt: true,
  updatedAt: true,
  occurredAt: true,
  callerNumber: true,
  receiverNumber: true,
  fileId: true,
  customerInteractionId: true,
  file: {
    select: {
      id: true,
      gcsPath: true,
      extension: true,
      originalName: true,
    },
  },
} satisfies CallRecordSelect;

export type CallRecordResponse = CallRecordGetPayload<{
  select: typeof callRecordSelect;
}>;

export type CallRecordCustomerInteractionClaimResponse = {
  callRecord: CallRecordResponse;
  customerInteraction: CustomerInteractionResponse;
};
