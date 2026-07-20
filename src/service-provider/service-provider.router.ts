import { Router } from "express";

import { requireAuth } from "../auth/auth.middleware.js";
import { asyncHandler } from "../lib/async-handler.js";
import { createCrudRouter } from "../lib/crud-router.js";
import {
  createServiceProvider,
  deleteServiceProvider,
  listServiceProviders,
  updateCommissionRates,
  updateServiceProvider,
} from "./service-provider.service.js";
import {
  parseCreateServiceProviderInput,
  parseListServiceProvidersInput,
  parseBulkCommissionRateInput,
  parseServiceProviderId,
  parseUpdateServiceProviderInput,
} from "./service-provider.validation.js";

const crudRouter = createCrudRouter({
  requireAuthentication: false,
  list: {
    responseKey: "serviceProviders",
    parseInput: parseListServiceProvidersInput,
    handler: listServiceProviders,
  },
  create: {
    responseKey: "serviceProvider",
    parseInput: parseCreateServiceProviderInput,
    handler: createServiceProvider,
  },
  update: {
    responseKey: "serviceProvider",
    parseId: parseServiceProviderId,
    parseInput: parseUpdateServiceProviderInput,
    handler: updateServiceProvider,
  },
  delete: {
    parseId: parseServiceProviderId,
    handler: deleteServiceProvider,
  },
});

export const serviceProviderRouter = Router();
serviceProviderRouter.use(requireAuth);
serviceProviderRouter.put(
  "/commission-rates",
  asyncHandler(async (request, response) => {
    const serviceProviders = await updateCommissionRates(
      parseBulkCommissionRateInput(request.body),
    );
    response.status(200).json({ serviceProviders });
  }),
);
serviceProviderRouter.use(crudRouter);
