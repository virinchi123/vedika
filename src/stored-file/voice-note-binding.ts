export type VoiceNoteBinding = {
  eventBookingId: string;
  operationId: string;
  interactionId: string;
  voiceNoteId: string;
};

const id = "[A-Za-z0-9_-]+";
const voiceNotePattern = new RegExp(`^(?:walk-ins/(${id})|documents/(${id})/voice-notes)/(${id})\\.[A-Za-z0-9]+$`);

const readLabel = (labels: Record<string, string>, name: string): string => labels[name]?.trim() ?? "";

export const isBound = (labels: Record<string, string>): boolean =>
  readLabel(labels, "interactionId") !== "" || readLabel(labels, "voiceNoteId") !== "";

/** The app decides by the same rules in its `walkInVoiceNoteBinding.ts`. */
export const decideBinding = (
  labels: Record<string, string>,
  gcsPath: string,
  { eventBookingId, operationId, interactionId, voiceNoteId }: VoiceNoteBinding,
): "bind" | "already bound" | "refuse" => {
  const [, walkInEventId, documentEventId, pathOperationId] = voiceNotePattern.exec(gcsPath) ?? [];
  const isUploadOfOperation =
    (walkInEventId ?? documentEventId) === eventBookingId &&
    pathOperationId === operationId &&
    readLabel(labels, "eventBookingId") === eventBookingId &&
    readLabel(labels, "documentKind").toLowerCase() === "voice-note" &&
    readLabel(labels, "operationId") === operationId;

  if (!isUploadOfOperation) {
    return "refuse";
  }

  if (!isBound(labels)) {
    return "bind";
  }

  return readLabel(labels, "interactionId") === interactionId && readLabel(labels, "voiceNoteId") === voiceNoteId
    ? "already bound"
    : "refuse";
};
