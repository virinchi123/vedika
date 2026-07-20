import { createCrudRouter } from "../lib/crud-router.js";
import { asyncHandler } from "../lib/async-handler.js";
import {
  createPaymentIdempotently,
  deletePayment,
  getPaymentById,
  listPayments,
  updatePayment,
} from "./payment.service.js";
import {
  parseCreatePaymentInput,
  parseListPaymentsInput,
  parsePaymentIdempotencyKey,
  parsePaymentId,
  parseUpdatePaymentInput,
} from "./payment.validation.js";

export const paymentRouter = createCrudRouter({
  list: {
    responseKey: "payments",
    parseInput: parseListPaymentsInput,
    handler: listPayments,
  },
  getById: {
    responseKey: "payment",
    parseId: parsePaymentId,
    handler: getPaymentById,
  },
  update: {
    responseKey: "payment",
    parseId: parsePaymentId,
    parseInput: parseUpdatePaymentInput,
    handler: updatePayment,
  },
  delete: {
    parseId: parsePaymentId,
    handler: deletePayment,
  },
});

paymentRouter.post(
  "/",
  asyncHandler(async (request, response) => {
    const result = await createPaymentIdempotently(
      parseCreatePaymentInput(request.body),
      parsePaymentIdempotencyKey(request.header("idempotency-key")),
    );

    response
      .status(201)
      .set("Idempotency-Replayed", result.idempotencyReplay ? "true" : "false")
      .json(result);
  }),
);
