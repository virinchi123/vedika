const quotePostgresIdentifier = (value: string): string => {
  return `"${value.replaceAll('"', '""')}"`;
};

export const sanitizePostgresConnectionUrl = (connectionUrl: string): string => {
  const url = new URL(connectionUrl);

  // node-postgres parses connectionString after the surrounding Pool config,
  // so a URL-level `options` value would otherwise replace our trusted
  // transaction search path.
  url.searchParams.delete("options");

  return url.toString();
};

export const buildPostgresConnectionConfig = (
  connectionUrl: string,
  schema: string,
) => ({
  connectionString: sanitizePostgresConnectionUrl(connectionUrl),
  options: `-c search_path=${quotePostgresIdentifier(schema)}`,
});
