export const TEST_DATABASE_DESTRUCTIVE_TARGET_ENV = "TEST_DATABASE_DESTRUCTIVE_TARGET";

type ConfiguredTestTarget = {
  nodeEnv: string | undefined;
  database: string;
  schema: string;
  destructiveTarget: string | undefined;
};

type ActiveTestTarget = {
  configuredDatabase: string;
  configuredSchema: string;
  activeDatabase: string | null | undefined;
  activeSchema: string | null | undefined;
};

const hasExplicitTestMarker = (value: string): boolean => {
  return /(?:^|[_-])test(?:[_-]|$)/i.test(value);
};

export const formatTestDatabaseDestructiveTarget = (
  database: string,
  schema: string,
): string => `${database}/${schema}`;

export const assertConfiguredTestDatabaseTarget = ({
  nodeEnv,
  database,
  schema,
  destructiveTarget,
}: ConfiguredTestTarget): void => {
  if (nodeEnv !== "test") {
    throw new Error("Refusing destructive test database access outside NODE_ENV=test.");
  }

  if (!hasExplicitTestMarker(database) && !hasExplicitTestMarker(schema)) {
    throw new Error(
      `Refusing destructive access to ${formatTestDatabaseDestructiveTarget(database, schema)} because neither identifier has a standalone test marker.`,
    );
  }

  const expectedTarget = formatTestDatabaseDestructiveTarget(database, schema);
  if (destructiveTarget !== expectedTarget) {
    throw new Error(
      `Refusing destructive access to ${expectedTarget}. Set ${TEST_DATABASE_DESTRUCTIVE_TARGET_ENV} exactly to "${expectedTarget}" to confirm this target.`,
    );
  }
};

export const assertActiveTestDatabaseTarget = ({
  configuredDatabase,
  configuredSchema,
  activeDatabase,
  activeSchema,
}: ActiveTestTarget): void => {
  if (
    activeDatabase !== configuredDatabase ||
    activeSchema !== configuredSchema
  ) {
    throw new Error(
      `Refusing destructive access because the active target is ${activeDatabase ?? "unknown"}/${activeSchema ?? "unknown"}, not the configured target ${configuredDatabase}/${configuredSchema}.`,
    );
  }
};
