export type PusheeErrorCode =
  | 'not_initialized'
  | 'invalid_tags'
  | 'invalid_event'
  | 'invalid_argument'
  | 'unauthenticated'
  | 'subscriber_limit_reached'
  | 'not_registered'
  | 'request_failed'
  | 'storage_failed'
  /** Live Activities on Android (or an iOS version without ActivityKit). */
  | 'unsupported_platform';

export class PusheeError extends Error {
  readonly code: PusheeErrorCode;
  /** HTTP status when the error came from the server. */
  readonly status: number | null;
  /** Field names from a 422 `errors` object (never the submitted values). */
  readonly fields: string[];

  constructor(code: PusheeErrorCode, message: string, status: number | null = null, fields: string[] = []) {
    super(message);
    this.name = 'PusheeError';
    this.code = code;
    this.status = status;
    this.fields = fields;
  }
}
