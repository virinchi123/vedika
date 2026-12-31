import { createCrudRouter } from "../lib/crud-router.js";
import { asyncHandler } from "../lib/async-handler.js";
import { parseEventBookingId } from "../event-booking/event-booking.validation.js";
import {
  replaceCustomerInteractionEventBookings,
  createCustomerInteraction,
  deleteCustomerInteraction,
  getCustomerInteractionById,
  listCustomerInteractions,
  tagCustomerInteraction,
  untagCustomerInteraction,
  updateCustomerInteractionIgnored,
  updateCustomerInteraction,
} from "./customer-interaction.service.js";
import {
  parseReplaceCustomerInteractionEventBookingsInput,
  parseCreateCustomerInteractionInput,
  parseCustomerInteractionId,
  parseIgnoreCustomerInteractionInput,
  parseListCustomerInteractionsInput,
  parseUpdateCustomerInteractionInput,
} from "./customer-interaction.validation.js";

export const customerInteractionRouter = createCrudRouter({
  list: {
    responseKey: "customerInteractions",
    parseInput: parseListCustomerInteractionsInput,
    handler: listCustomerInteractions,
  },
  getById: {
    responseKey: "customerInteraction",
    parseId: parseCustomerInteractionId,
    handler: getCustomerInteractionById,
  },
  create: {
    responseKey: "customerInteraction",
    parseInput: parseCreateCustomerInteractionInput,
    handler: createCustomerInteraction,
  },
  update: {
    responseKey: "customerInteraction",
    parseId: parseCustomerInteractionId,
    parseInput: parseUpdateCustomerInteractionInput,
    handler: updateCustomerInteraction,
  },
  delete: {
    parseId: parseCustomerInteractionId,
    handler: deleteCustomerInteraction,
  },
});

customerInteractionRouter.patch(
  "/:id/event-bookings",
  asyncHandler(async (request, response) => {
    const customerInteraction = await replaceCustomerInteractionEventBookings(
      parseCustomerInteractionId(request.params.id),
      parseReplaceCustomerInteractionEventBookingsInput(request.body),
    );

    response.status(200).json({
      customerInteraction,
    });
  }),
);

customerInteractionRouter.put(
  "/:id/event-bookings/:eventBookingId",
  asyncHandler(async (request, response) => {
    const customerInteraction = await tagCustomerInteraction(
      parseCustomerInteractionId(request.params.id),
      parseEventBookingId(request.params.eventBookingId),
    );

    response.status(200).json({
      customerInteraction,
    });
  }),
);

customerInteractionRouter.delete(
  "/:id/event-bookings/:eventBookingId",
  asyncHandler(async (request, response) => {
    await untagCustomerInteraction(
      parseCustomerInteractionId(request.params.id),
      parseEventBookingId(request.params.eventBookingId),
    );

    response.status(204).send();
  }),
);

customerInteractionRouter.patch(
  "/:id/ignore",
  asyncHandler(async (request, response) => {
    const customerInteraction = await updateCustomerInteractionIgnored(
      parseCustomerInteractionId(request.params.id),
      parseIgnoreCustomerInteractionInput(request.body),
    );

    response.status(200).json({
      customerInteraction,
    });
  }),
);
