// One error type for every expected failure in a scrape. The API layer maps
// these to HTTP responses; unexpected errors stay unexpected.
export class ScrapeError extends Error {
  readonly code: string;
  readonly httpStatus: number;
  // Internal detail for the server log only: which rule fired, at which
  // redirect hop, and similar facts an operator needs. It is never copied
  // into a caller response.
  logFields?: Record<string, string | number>;

  constructor(code: string, message: string, httpStatus = 400) {
    super(message);
    this.name = 'ScrapeError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}
