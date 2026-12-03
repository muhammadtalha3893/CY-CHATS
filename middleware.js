export const config = {
  matcher: '/((?!api/).*)',
};

const CSP_VALUE = [
  "default-src 'self'",
  "script-src 'self' 'sha256-i7UqM/qk1qmk2MfF75t/dyAx6swILhP+vJAZMllaeHQ='",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "connect-src 'self' wss:",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join('; ');

export default function middleware() {
  return new Response(null, {
    headers: {
      'x-middleware-next': '1',
      'Content-Security-Policy': CSP_VALUE,
      'X-Frame-Options': 'DENY',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      'Permissions-Policy': 'camera=(self), microphone=(self), geolocation=()',
      'Strict-Transport-Security': 'max-age=63072000; includeSubDomains; preload',
    },
  });
}
