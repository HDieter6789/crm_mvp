// Shared by server-side input validation and client-side link rendering
// (#32): stored external links (e.g. Document.externalUrl) may only be
// http(s) — "javascript:", "data:" etc. would become stored XSS in an href.

const ALLOWED_PROTOCOLS = new Set(["http:", "https:"]);

/** True for an absolute http:// or https:// URL with a host. */
export function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value.trim());
    return ALLOWED_PROTOCOLS.has(url.protocol) && url.hostname !== "";
  } catch {
    return false;
  }
}

/**
 * `href` for rendering a stored external link: the normalized URL if it is
 * http(s), otherwise `undefined` (render plain text, no link). Records saved
 * before the server-side check may still hold other schemes. Render with
 * `target="_blank" rel={EXTERNAL_LINK_REL}`.
 */
export function safeExternalHref(value: string | null | undefined): string | undefined {
  if (!value || !isHttpUrl(value)) return undefined;
  return new URL(value.trim()).href;
}

export const EXTERNAL_LINK_REL = "noopener noreferrer";
