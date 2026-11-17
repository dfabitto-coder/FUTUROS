import crypto from 'crypto';

/**
 * Generates ISO 8601 timestamp with milliseconds required by OKX API v5
 * Example: 2026-11-17T20:28:03.124Z
 */
export function getOkxTimestamp(): string {
  return new Date().toISOString();
}

/**
 * Computes OKX v5 HMAC-SHA256 signature encoded in Base64.
 * Prehash format: timestamp + method.toUpperCase() + requestPath + body
 */
export function signOkxRequest(
  timestamp: string,
  method: string,
  requestPath: string,
  body: string,
  secretKey: string
): string {
  const prehash = `${timestamp}${method.toUpperCase()}${requestPath}${body}`;
  return crypto.createHmac('sha256', secretKey).update(prehash).digest('base64');
}

/**
 * Computes OKX WebSocket login signature:
 * timestamp (unix epoch seconds) + 'GET' + '/users/self/verify'
 */
export function signOkxWsLogin(timestampSeconds: string, secretKey: string): string {
  const prehash = `${timestampSeconds}GET/users/self/verify`;
  return crypto.createHmac('sha256', secretKey).update(prehash).digest('base64');
}
