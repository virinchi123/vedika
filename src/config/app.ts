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
  callRecordEventarcAudience: runtimeConfig.callRecordEvents.audience,
  callRecordEventarcServiceAccountEmail: runtimeConfig.callRecordEvents.serviceAccountEmail,
} as const;
