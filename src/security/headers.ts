import type { NextFunction, Request, Response } from 'express';

// Security response headers, set on every response the app sends,
// including errors. The playground page gets a content security policy
// that allows only its own scripts, styles and fetches; API and health
// responses are JSON and get the deny-all policy instead. The HSTS value
// takes effect when the service sits behind a TLS terminator, which is
// where a self-hosted deployment is expected to put one; it is sent on
// plain HTTP too, where browsers ignore it.

const PAGE_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; worker-src 'self'; manifest-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
const JSON_CSP = "default-src 'none'; sandbox";
const PERMISSIONS_POLICY =
  'accelerometer=(), camera=(), geolocation=(), gyroscope=(), magnetometer=(), microphone=(), payment=(), usb=(), interest-cohort=()';

export function securityHeaders(request: Request, response: Response, next: NextFunction): void {
  const isJsonRoute = request.path.startsWith('/api/') || request.path === '/health';
  response.setHeader('Content-Security-Policy', isJsonRoute ? JSON_CSP : PAGE_CSP);
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('X-Frame-Options', 'DENY');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('Permissions-Policy', PERMISSIONS_POLICY);
  response.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  response.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
  response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  response.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
  response.setHeader('X-XSS-Protection', '0');
  response.setHeader('Strict-Transport-Security', 'max-age=63072000; includeSubDomains');
  if (isJsonRoute || request.path === '/' || request.path.endsWith('.html')) {
    response.setHeader('Cache-Control', 'no-store');
  }
  next();
}
