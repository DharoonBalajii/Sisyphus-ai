export function contentSecurityPolicy(input: {
  readonly development: boolean;
  readonly nonce: string;
  readonly supabaseUrl: string | undefined;
}): string {
  const directives: Readonly<Record<string, readonly string[]>> = {
    "default-src": ["'self'"],
    "base-uri": ["'none'"],
    "connect-src": [
      "'self'",
      // The browser signs in with Supabase directly.
      ...(input.supabaseUrl === undefined ? [] : [new URL(input.supabaseUrl).origin]),
      ...(input.development ? ["ws:"] : []),
    ],
    "form-action": ["'self'"],
    "frame-ancestors": ["'none'"],
    "frame-src": ["'none'"],
    "img-src": ["'self'", "data:"],
    "object-src": ["'none'"],
    // Scripts that carry the nonce may load the chunks they need. Next.js fast
    // refresh evaluates code and adds style elements during development only.
    "script-src": [
      "'self'",
      `'nonce-${input.nonce}'`,
      "'strict-dynamic'",
      ...(input.development ? ["'unsafe-eval'"] : []),
    ],
    "style-src": ["'self'", ...(input.development ? ["'unsafe-inline'"] : [])],
  };
  return Object.entries(directives)
    .map(([name, sources]) => `${name} ${sources.join(" ")}`)
    .join("; ");
}
