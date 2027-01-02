import { CustomerInteractionType } from "../generated/prisma/enums.js";
import { getDayInIndia } from "../lib/day-in-india.js";
import { getOccurredAt, type CallRecordingObject } from "./call-record-storage.js";
import type { CallRecordingSkipReasonCode } from "./call-recording-log.js";

const callRecordingPathPattern = /^call-recordings\/(incoming|outgoing)\/(\d{4})\/(\d{2})\/(\d{2})\/([^/]+)__([0-9]{10})__([0-9]{10})\.([^.\/]+)$/;
const allowedExtensions = new Set(["mp3", "m4a", "ogg", "wav"]);
const interactionTypeByRecordingDirection = {
  incoming: CustomerInteractionType.PHONE_IN,
  outgoing: CustomerInteractionType.PHONE_OUT,
} as const;

export type ParsedCallRecording = {
  callId: string;
  callerNumber: string;
  receiverNumber: string;
  extension: string;
  interactionType: CustomerInteractionType;
  occurredAt: Date;
  originalName: string;
};

class CallRecordingValidationError extends Error {
  constructor(readonly reasonCode: CallRecordingSkipReasonCode) {
    super(reasonCode);
  }
}

export const parseCallRecording = (object: CallRecordingObject): ParsedCallRecording => {
  if (object.path === null) {
    throw new CallRecordingValidationError("missing_object_name");
  }

  const occurredAt = getOccurredAt(object);

  if (occurredAt === null) {
    throw new CallRecordingValidationError(
      object.recordedAt === null ? "missing_time_created" : "invalid_recorded_at",
    );
  }

  const match = callRecordingPathPattern.exec(object.path);

  if (match === null) {
    throw new CallRecordingValidationError("invalid_path");
  }

  if (match[0] !== object.path) {
    throw new CallRecordingValidationError("invalid_path");
  }

  const [, direction, year, month, day, callId, callerNumber, receiverNumber, rawExtension] = match;
  const extension = rawExtension!.toLowerCase();

  if (!callId || callId.includes("__")) {
    throw new CallRecordingValidationError("invalid_call_id");
  }

  if (!allowedExtensions.has(extension)) {
    throw new CallRecordingValidationError("unsupported_extension");
  }

  if (`${year}-${month}-${day}` !== getDayInIndia(occurredAt)) {
    throw new CallRecordingValidationError("date_mismatch");
  }

  return {
    callId,
    callerNumber: callerNumber!,
    receiverNumber: receiverNumber!,
    extension,
    interactionType:
      interactionTypeByRecordingDirection[
        direction as keyof typeof interactionTypeByRecordingDirection
      ],
    occurredAt,
    originalName: object.path.slice(object.path.lastIndexOf("/") + 1),
  };
};

export const getValidationReasonCode = (
  error: unknown,
): CallRecordingSkipReasonCode =>
  error instanceof CallRecordingValidationError
    ? error.reasonCode
    : "invalid_path";
