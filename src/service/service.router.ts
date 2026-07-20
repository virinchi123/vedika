import { createCrudRouter } from "../lib/crud-router.js";
import { asyncHandler } from "../lib/async-handler.js";
import { applyServiceFinancialBatch } from "../payment/payment.service.js";
import {
  parsePaymentIdempotencyKey,
  parseServiceFinancialBatchInput,
} from "../payment/payment.validation.js";
import { HttpError } from "../auth/http-error.js";
import {
  getServiceById,
  replaceServiceInvoice,
  updateService,
} from "./service.service.js";
import {
  parseReplaceServiceInvoiceInput,
  parseServiceId,
  parseUpdateServiceInput,
} from "./service.validation.js";

export const serviceRouter = createCrudRouter({
  getById: {
    responseKey: "service",
    parseId: parseServiceId,
    handler: getServiceById,
  },
});

serviceRouter.patch(
  "/:id",
  asyncHandler(async (request, response) => {
    const service = await updateService(
      parseServiceId(request.params.id),
      parseUpdateServiceInput(request.body),
    );

    response.status(200).json({
      service,
    });
  }),
);

serviceRouter.put(
  "/:id/invoice",
  asyncHandler(async (request, response) => {
    const result = await replaceServiceInvoice(
      parseServiceId(request.params.id),
      parseReplaceServiceInvoiceInput(request.body),
    );
    response.status(200).json(result);
  }),
);

serviceRouter.post(
  "/:id/financial-batches",
  asyncHandler(async (request, response) => {
    const idempotencyKey = parsePaymentIdempotencyKey(
      request.header("idempotency-key"),
    );
    if (idempotencyKey === null) {
      throw new HttpError(400, "Idempotency-Key is required.");
    }
    const result = await applyServiceFinancialBatch(
      parseServiceId(request.params.id),
      parseServiceFinancialBatchInput(request.body),
      idempotencyKey,
    );
    response
      .status(200)
      .set("Idempotency-Replayed", result.idempotencyReplay ? "true" : "false")
      .json(result);
  }),
);
