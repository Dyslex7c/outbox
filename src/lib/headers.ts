export const REDACTED_VALUE = "[redacted]";

const SENSITIVE_HEADER_NAMES = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
]);

export function isSensitiveHeader(name: string): boolean {
  return SENSITIVE_HEADER_NAMES.has(name.toLowerCase());
}

/**
 * Normalizes inbound header names to lowercase and replaces sensitive headers
 * (Authorization, Cookie, etc.) with "[redacted]" before storing or returning.
 */
export function normalizeAndRedactHeaders(
  input: Headers | Record<string, string | string[] | undefined>,
): Record<string, string> {
  const out: Record<string, string> = {};

  if (input instanceof Headers) {
    input.forEach((value, key) => {
      const lower = key.toLowerCase();
      out[lower] = isSensitiveHeader(lower) ? REDACTED_VALUE : value;
    });
    return out;
  }

  for (const [key, rawValue] of Object.entries(input)) {
    if (rawValue === undefined) continue;
    const lower = key.toLowerCase();
    if (isSensitiveHeader(lower)) {
      out[lower] = REDACTED_VALUE;
    } else {
      out[lower] = Array.isArray(rawValue) ? rawValue.join(", ") : rawValue;
    }
  }

  return out;
}

/**
 * Defensive copy helper for API responses / UI display.
 */
export function redactHeaders(
  headers: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    out[key] = isSensitiveHeader(key) ? REDACTED_VALUE : value;
  }
  return out;
}
