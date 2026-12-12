/**
 * Domain/HTTP errors. Handlers throw these; the HTTP wrapper turns them into
 * RFC 7807-style problem responses so every service answers errors the same way.
 */
export class HttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export const badRequest = (message: string, details?: unknown) =>
  new HttpError(400, "bad_request", message, details);
export const unauthorized = (message = "Authentication required") =>
  new HttpError(401, "unauthorized", message);
export const forbidden = (message = "You do not have permission to perform this action") =>
  new HttpError(403, "forbidden", message);
export const notFound = (message = "Resource not found") => new HttpError(404, "not_found", message);
export const conflict = (message: string, code = "conflict") => new HttpError(409, code, message);
export const serviceUnavailable = (message = "A dependency is temporarily unavailable") =>
  new HttpError(503, "service_unavailable", message);
