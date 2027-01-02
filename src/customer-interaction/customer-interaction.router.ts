import { requirePermission } from "../access/require-permission.js";
import { createCrudRouter } from "../lib/crud-router.js";
import { asyncHandler } from "../lib/async-handler.js";
import { parseCreateEventForCallInput, parseEventBookingId } from "../event-booking/event-booking.validation.js";
import { createEventForCall } from "../event-booking/event-for-call.js";
import { suggestEvents } from "../event-booking/event-suggestions.js";
import { countCalls } from "./call-list.js";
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
  parseCallPeriod,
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

// Before "/:id", which would take "counts" for an id.
customerInteractionRouter.get(
  "/counts",
  asyncHandler(async (request, response) => {
    response.status(200).json({ counts: await countCalls(parseCallPeriod(request.query)) });
  }),
);

customerInteractionRouter.get(
  "/:id",
  asyncHandler(async (request, response) => {
    const customerInteraction = await getCustomerInteractionById(
      parseCustomerInteractionId(request.params.id),
    );

    response.status(200).json({
      customerInteraction,
    });
  }),
);

// Only for those who can tag the call, though it changes nothing.
customerInteractionRouter.get(
  "/:id/event-suggestions",
  requirePermission("business.write"),
  asyncHandler(async (request, response) => {
    response.status(200).json(await suggestEvents(parseCustomerInteractionId(request.params.id)));
  }),
);

// A route of its own, so that a server from before makes nothing instead of an event without its tag.
customerInteractionRouter.post(
  "/:id/event",
  asyncHandler(async (request, response) => {
    const { isNew, ...answer } = await createEventForCall(
      parseCustomerInteractionId(request.params.id),
      parseCreateEventForCallInput(request.body),
    );

    response.status(isNew ? 201 : 200).json(answer);
  }),
);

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
