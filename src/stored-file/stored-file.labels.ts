export const packedLabelName = "vedika";
export const downloadTokenLabelName = "firebaseStorageDownloadTokens";
/** The label `state` of a file that was uploaded before its event was saved with it. It keeps the label afterwards. */
export const draftState = "draft";
/** The label with the time at which a removed document was last brought back. */
export const restoredAtLabelName = "restoredAt";

const readTexts = (value: unknown): Record<string, string> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return {};
  }

  return Object.fromEntries(
    Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );
};

// Google writes label names from upload headers in small letters and refuses characters outside ASCII, so all labels
// travel as one.
export const packLabels = (labels: Record<string, string>): string =>
  Buffer.from(JSON.stringify(labels)).toString("base64url");

const readPackedLabels = (value: unknown): Record<string, string> => {
  if (typeof value !== "string") {
    return {};
  }

  try {
    return readTexts(JSON.parse(Buffer.from(value, "base64url").toString()));
  } catch {
    return {};
  }
};

/** Reads packed labels and separate ones. A separate label wins, because labels are changed separately after an upload. */
export const unpackLabels = (metadata: Record<string, unknown> | undefined): Record<string, string> => {
  const {
    [packedLabelName]: _packedLabel,
    [downloadTokenLabelName]: _downloadToken,
    ...labels
  } = { ...readPackedLabels(metadata?.[packedLabelName]), ...readTexts(metadata) };

  return labels;
};
