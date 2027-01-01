export class HttpError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
    // For a refusal that the app has to tell apart from others with the same status.
    public readonly code?: string,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export const isHttpError = (error: unknown): error is HttpError => error instanceof HttpError;
