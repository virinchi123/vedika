import { runtimeConfig } from "./env.js";

export const appConfig = {
  nodeEnv: runtimeConfig.nodeEnv as string,
  port: runtimeConfig.app.port,
  trustProxyHops: runtimeConfig.app.trustProxyHops,
  jwtSecret: runtimeConfig.auth.jwtSecret,
  accessTokenTtlMinutes: runtimeConfig.auth.accessTokenTtlMinutes,
  refreshTokenTtlDays: runtimeConfig.auth.refreshTokenTtlDays,
  authRateLimitWindowMs: runtimeConfig.auth.rateLimitWindowMs,
  authRateLimitMaxRequests: runtimeConfig.auth.rateLimitMaxRequests,
  // Fixed, so changing the sign-in limit leaves it alone.
  phoneWhitelistRateLimitWindowMs: 60_000,
  phoneWhitelistRateLimitMaxRequests: 10,
  callRecordEventarcAudience: runtimeConfig.callRecordEvents.audience,
  callRecordEventarcServiceAccountEmail: runtimeConfig.callRecordEvents.serviceAccountEmail,
  /** Null when fetching from Plivo isn't set up. */
  plivo: runtimeConfig.plivo,
  recordingFetchAudience: runtimeConfig.recordingFetch.audience,
  recordingFetchServiceAccountEmail: runtimeConfig.recordingFetch.serviceAccountEmail,
} as const;
