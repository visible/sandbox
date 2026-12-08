/** error answered by the Tuist API with its stable `code` */
export class TuistError extends Error {
  /** HTTP status */
  readonly status: number;
  /** stable Tuist error code such as `not_found` or `fleet_busy` */
  readonly code: string | undefined;
  /** seconds from the `retry-after` header when present */
  readonly retryAfter: number | undefined;

  constructor(
    message: string,
    status: number,
    code?: string,
    retryAfter?: number
  ) {
    super(message);
    this.name = "TuistError";
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}
