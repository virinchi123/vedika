import type { Request } from "express";

import { isAllowed } from "../access/permissions.js";
import { createCrudRouter } from "../lib/crud-router.js";
import { asyncHandler } from "../lib/async-handler.js";
import { listBookedServices } from "./booked-services.js";
import { changeEventBooking } from "./event-booking-changes.service.js";
import { parseEventBookingChangesInput } from "./event-booking-changes.validation.js";
import {
  changeEventBookingStatus,
  createEventBooking,
  deleteEventBooking,
  getEventBookingById,
  listEventBookings,
  updateEventBooking,
} from "./event-booking.service.js";
import {
  parseChangeEventBookingStatusInput,
  parseCreateEventBookingInput,
  parseEventBookingId,
  parseListBookedServicesInput,
  parseListEventBookingsInput,
  parseSearchEventsInput,
  parseUpdateEventBookingInput,
} from "./event-booking.validation.js";
import { searchEvents } from "./event-search.js";

export const eventBookingRouter = createCrudRouter({
  list: {
    responseKey: "eventBookings",
    parseInput: parseListEventBookingsInput,
    handler: listEventBookings,
  },
  create: {
    responseKey: "eventBooking",
    parseInput: parseCreateEventBookingInput,
    handler: createEventBooking,
  },
  delete: {
    parseId: parseEventBookingId,
    handler: deleteEventBooking,
  },
});

// Before the route with an id, which would take it.
eventBookingRouter.get(
  "/booked-services",
  asyncHandler(async (request, response) => {
    response.status(200).json(await listBookedServices(parseListBookedServicesInput(request.query)));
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

// A POST, so that customers' names don't stand in request logs.
eventBookingRouter.post(
  "/search",
  asyncHandler(async (request, response) => {
    response.status(200).json(await searchEvents(parseSearchEventsInput(request.body)));
  }),
);

const getSaveOptions = (request: Request) => ({
  mayChangeTimes: isAllowed(request.user?.roles ?? [], "event.changeTimes"),
});

// Added here because some of what they change needs a permission of its own.
eventBookingRouter.put(
  "/:id",
  asyncHandler(async (request, response) => {
    const eventBooking = await updateEventBooking(
      parseEventBookingId(request.params.id),
      parseUpdateEventBookingInput(request.body),
      getSaveOptions(request),
    );

    response.status(200).json({
      eventBooking,
    });
  }),
);

eventBookingRouter.patch(
  "/:id",
  asyncHandler(async (request, response) => {
    const id = parseEventBookingId(request.params.id);
    const changes = parseEventBookingChangesInput(request.body, id);
    const eventBooking = await changeEventBooking(id, changes, getSaveOptions(request));

    response.status(200).json({
      eventBooking,
    });
  }),
);

eventBookingRouter.patch(
  "/:id/status",
  asyncHandler(async (request, response) => {
    const eventBooking = await changeEventBookingStatus(
      parseEventBookingId(request.params.id),
      parseChangeEventBookingStatusInput(request.body),
    );

    response.status(200).json({
      eventBooking,
    });
  }),
);
