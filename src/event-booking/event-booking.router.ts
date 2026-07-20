import { createCrudRouter } from "../lib/crud-router.js";
import { asyncHandler } from "../lib/async-handler.js";
import {
  createEventBookingIdempotently,
  deleteEventBooking,
  getEventBookingById,
  listEventBookings,
  updateEventBooking,
  addEventBookingServiceProviders,
} from "./event-booking.service.js";
import {
  parseCreateEventBookingInput,
  parseEventBookingId,
  parseIdempotencyKey,
  parseListEventBookingsInput,
  parseUpdateEventBookingInput,
  parseAddEventBookingServiceProvidersInput,
} from "./event-booking.validation.js";

export const eventBookingRouter = createCrudRouter({
  list: {
    responseKey: "eventBookings",
    parseInput: parseListEventBookingsInput,
    handler: listEventBookings,
  },
  update: {
    responseKey: "eventBooking",
    parseId: parseEventBookingId,
    parseInput: parseUpdateEventBookingInput,
    handler: updateEventBooking,
  },
  delete: {
    parseId: parseEventBookingId,
    handler: deleteEventBooking,
  },
});

eventBookingRouter.post(
  "/",
  asyncHandler(async (request, response) => {
    const result = await createEventBookingIdempotently(
      parseCreateEventBookingInput(request.body),
      parseIdempotencyKey(request.header("idempotency-key")),
    );

    response
      .status(201)
      .set("Idempotency-Replayed", result.idempotencyReplay ? "true" : "false")
      .json(result);
  }),
);

eventBookingRouter.get(
  "/:id",
  asyncHandler(async (request, response) => {
    const eventBooking = await getEventBookingById(
      parseEventBookingId(request.params.id),
    );

    response.status(200).json({
      eventBooking,
    });
  }),
);

eventBookingRouter.patch(
  "/:id/service-providers",
  asyncHandler(async (request, response) => {
    const eventBooking = await addEventBookingServiceProviders(
      parseEventBookingId(request.params.id),
      parseAddEventBookingServiceProvidersInput(request.body),
    );
    response.status(200).json({ eventBooking });
  }),
);
