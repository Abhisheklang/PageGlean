// One error type for every expected failure in a scrape. The API layer maps
// these to HTTP responses; unexpected errors stay unexpected.
export class ScrapeError extends Error {
  readonly code: string;
  readonly httpStatus: number;

  constructor(code: string, message: string, httpStatus = 400) {
    super(message);
    this.name = 'ScrapeError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}
