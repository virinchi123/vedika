import type { RequestHandler } from "express";
import { createRemoteJWKSet, jwtVerify } from "jose";

import { asyncHandler } from "../lib/async-handler.js";
import { HttpError } from "./http-error.js";

const googleCertificates = createRemoteJWKSet(
  new URL("https://www.googleapis.com/oauth2/v3/certs"),
);

export type GoogleCaller = { audience: string | null; serviceAccountEmail: string | null };

export type VerifyIdentityToken = (
  token: string,
  audience: string,
) => Promise<{ email?: unknown; email_verified?: unknown }>;

const verifyGoogleIdentityToken: VerifyIdentityToken = async (token, audience) => {
  const { payload } = await jwtVerify(token, googleCertificates, {
    audience,
    issuer: ["https://accounts.google.com", "accounts.google.com"],
  });

  return {
    email: payload.email,
    email_verified: payload.email_verified,
  };
};

type TestIdentity = { verify: VerifyIdentityToken; callers: Record<string, GoogleCaller> };

let testIdentity: TestIdentity | null = null;

/** `callers` are by name and replace every `getCaller`: a name that is missing isn't configured. */
export const setGoogleIdentityForTesting = (input: TestIdentity): void => {
  if (process.env.NODE_ENV !== "test") {
    throw new Error("The check of Google's identity tokens can only be replaced with NODE_ENV=test.");
  }

  testIdentity = input;
};

export const resetGoogleIdentityForTesting = (): void => {
  testIdentity = null;
};

const extractBearerToken = (name: string, authorizationHeader: string | undefined): string => {
  if (authorizationHeader === undefined) {
    throw new HttpError(401, `Missing ${name} identity token.`);
  }

  const [scheme, token] = authorizationHeader.split(" ");

  if (scheme !== "Bearer" || token === undefined) {
    throw new HttpError(401, `Invalid ${name} identity token.`);
  }

  return token;
};

/**
 * Verifies the Google-issued OIDC token that a Google service, such as an
 * Eventarc trigger, attaches to its requests.
 * This is application-level protection because the API also serves public
 * mobile traffic and therefore cannot rely on service-wide Cloud Run IAM.
 *
 * `name` starts the messages, for example "Eventarc". `getCaller` is read on each request.
 */
export const requireGoogleCaller = ({
  name,
  notConfiguredMessage,
  getCaller,
}: {
  name: string;
  notConfiguredMessage: string;
  getCaller: () => GoogleCaller;
}): RequestHandler =>
  asyncHandler(async (request, _response, next) => {
    const caller = testIdentity === null ? getCaller() : testIdentity.callers[name];
    const audience = caller?.audience ?? null;
    const serviceAccountEmail = caller?.serviceAccountEmail ?? null;
    const verify = testIdentity?.verify ?? verifyGoogleIdentityToken;

    if (audience === null || serviceAccountEmail === null) {
      throw new HttpError(503, notConfiguredMessage);
    }

    try {
      const payload = await verify(
        extractBearerToken(name, request.header("authorization")),
        audience,
      );

      if (payload.email !== serviceAccountEmail || payload.email_verified !== true) {
        throw new HttpError(401, `Invalid ${name} identity token.`);
      }
    } catch (error) {
      if (error instanceof HttpError) {
        throw error;
      }

      throw new HttpError(401, `Invalid or expired ${name} identity token.`);
    }

    next();
  });
