export const resolvePublicRegistrationEnabled = (
  environment: string,
  configuredValue: string | undefined,
): boolean => {
  // Production accounts are provisioned administratively. An environment
  // variable must never turn the public signup surface back on in production.
  if (environment === "production") {
    return false;
  }

  if (configuredValue === undefined) {
    return environment === "test";
  }

  return configuredValue.trim().toLowerCase() === "true";
};
