export type VerificationServiceErrorCode =
  "verification_timeout" | "verification_circuit_open" | "verification_unavailable";

export class VerificationServiceError extends Error {
  readonly statusCode: 503 | 504;
  readonly code: VerificationServiceErrorCode;
  readonly retryAfterSeconds?: number;

  constructor(
    message: string,
    statusCode: 503 | 504,
    code: VerificationServiceErrorCode,
    options?: { cause?: unknown; retryAfterSeconds?: number },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "VerificationServiceError";
    this.statusCode = statusCode;
    this.code = code;
    this.retryAfterSeconds = options?.retryAfterSeconds;
  }
}

export function isVerificationServiceError(err: unknown): err is VerificationServiceError {
  return (
    err instanceof VerificationServiceError ||
    (typeof err === "object" &&
      err !== null &&
      (err as { name?: unknown }).name === "VerificationServiceError" &&
      ((err as { statusCode?: unknown }).statusCode === 503 ||
        (err as { statusCode?: unknown }).statusCode === 504))
  );
}
