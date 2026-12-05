/** An error that becomes the API's `{"error":{"code","message"}}` response. */
export class ApiError extends Error {
  /**
   * @param {number} status HTTP status
   * @param {string} code machine-readable code
   * @param {string} message human-readable message
   * @param {Record<string,string>} [headers] extra response headers
   */
  constructor(status, code, message, headers = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

export const badRequest = (message, code = 'invalid_request') => new ApiError(400, code, message);
export const unauthorized = (message = 'Missing or invalid credentials') => new ApiError(401, 'unauthorized', message);
export const upstream = (message = 'Chain RPC unavailable') => new ApiError(503, 'upstream_unavailable', message);
