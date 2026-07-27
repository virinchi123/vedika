import { createRemoteJWKSet, jwtVerify } from "jose";
import type { RequestHandler } from "express";
import { performance } from "node:perf_hooks";

import { HttpError } from "../auth/http-error.js";
import { appConfig } from "../config/app.js";
import { asyncHandler } from "../lib/async-handler.js";

const googleCertificates = createRemoteJWKSet(
  new URL("https://www.googleapis.com/oauth2/v3/certs"),
);

type EventarcIdentityClaims = {
  email?: unknown;
  email_verified?: unknown;
};

type EventarcIdentityTokenVerifier = (
  token: string,
  audience: string,
) => Promise<EventarcIdentityClaims>;

type EventarcAuthConfiguration = {
  audience: string | null;
  serviceAccountEmail: string | null;
  verifyIdentityToken: EventarcIdentityTokenVerifier;
};

const verifyGoogleIdentityToken: EventarcIdentityTokenVerifier = async (
  token,
  audience,
) => {
  const { payload } = await jwtVerify(token, googleCertificates, {
    audience,
    issuer: ["https://accounts.google.com", "accounts.google.com"],
  });

  return {
    email: payload.email,
    email_verified: payload.email_verified,
  };
};

let testConfiguration: EventarcAuthConfiguration | null = null;

export const setCallRecordEventarcAuthForTesting = (
  configuration: EventarcAuthConfiguration,
): void => {
  if (appConfig.nodeEnv !== "test") {
    throw new Error("Eventarc authentication can only be overridden in tests.");
  }

  testConfiguration = configuration;
};

export const resetCallRecordEventarcAuthForTesting = (): void => {
  testConfiguration = null;
};

const getEventarcAuthConfiguration = (): EventarcAuthConfiguration =>
  testConfiguration ?? {
    audience: appConfig.callRecordEventarcAudience,
    serviceAccountEmail: appConfig.callRecordEventarcServiceAccountEmail,
    verifyIdentityToken: verifyGoogleIdentityToken,
  };

const extractBearerToken = (authorizationHeader: string | undefined): string => {
  if (authorizationHeader === undefined) {
    throw new HttpError(401, "Missing Eventarc identity token.");
  }

  const [scheme, token] = authorizationHeader.split(" ");

  if (scheme !== "Bearer" || token === undefined) {
    throw new HttpError(401, "Invalid Eventarc identity token.");
  }

  return token;
};

/**
 * Verifies the Google-issued OIDC token attached by the Eventarc trigger.
 * This is application-level protection because the API also serves public
 * mobile traffic and therefore cannot rely on service-wide Cloud Run IAM.
 */
export const requireCallRecordEventarcAuth: RequestHandler = asyncHandler(
  async (request, response, next) => {
    const startedAt = performance.now();
    response.locals.callRecordEventarcStartedAt = startedAt;
    const {
      audience,
      serviceAccountEmail,
      verifyIdentityToken,
    } = getEventarcAuthConfiguration();

    if (audience === null || serviceAccountEmail === null) {
      throw new HttpError(503, "Call-record Eventarc ingestion is not configured.");
    }

    try {
      const payload = await verifyIdentityToken(
        extractBearerToken(request.header("authorization")),
        audience,
      );

      if (payload.email !== serviceAccountEmail || payload.email_verified !== true) {
        throw new HttpError(401, "Invalid Eventarc identity token.");
      }
    } catch (error) {
      if (error instanceof HttpError) {
        throw error;
      }

      throw new HttpError(401, "Invalid or expired Eventarc identity token.");
    } finally {
      response.locals.callRecordEventarcAuthDurationMs = performance.now() - startedAt;
    }

    next();
  },
);
