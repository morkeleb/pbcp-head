// The head-served media a stored card shows: the diagrams the head drew (/api/me/svg/{hash}, RFC 0.9 §3.1 "Mermaid":
// "A head MAY pre-render fences to SVG server-side and serve the SVG") and remote images through the head's proxy
// (/api/me/img). The page keeps the card's HTML on the device (app/(ui)/local/), but these are fetched by <img>, so the
// device keeps them too, in the service worker's media cache (lib/pwa/service-worker.ts), fetched after each sync
// (app/(ui)/local/media.ts). Offline, every card in the store shows its diagrams, in either theme.
//
// Pure: no DOM, no caches, so it is tested as it is.

/** The service worker's media cache, which the page fills ahead of time and the worker answers from, cache-first. */
export const MEDIA_CACHE = 'pbcp-media';

/** The fields of a stored card that carry rendered HTML or an image address. */
export interface MediaCard {
  rendered_html?: string | null;
  rendered_lead?: string | null;
  first_visual?: { src: string } | null;
}

const SRC = /\ssrc="([^"]*)"/g;

/** An attribute value as the browser reads it: the entities the renderer writes in an address decoded. */
const unescape = (v: string) => v.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');

/** A drawn diagram's address for the page's theme: `?theme=dark` on a dark page (app/api/me/svg). Other images as they are. */
export function themedSrc(src: string, dark: boolean): string {
  if (!src.startsWith('/api/me/svg/')) return src;
  const bare = src.replace(/[?&]theme=dark\b/, '');
  return dark ? `${bare}${bare.includes('?') ? '&' : '?'}theme=dark` : bare;
}

/**
 * Every head-served address a card shows, as the page will ask for it: each drawn diagram in both themes (the phone can
 * switch to dark while offline), each proxied image as written. Data URIs and other origins are left out: the first
 * need nothing, the second the renderer never emits (§3.1 Images).
 */
export function mediaUrls(card: MediaCard): string[] {
  const out = new Set<string>();
  const add = (raw: string) => {
    const src = unescape(raw);
    if (src.startsWith('/api/me/svg/')) {
      out.add(themedSrc(src, false));
      out.add(themedSrc(src, true));
    } else if (src.startsWith('/api/me/img?') || src === '/api/me/img') out.add(src);
  };
  for (const html of [card.rendered_html, card.rendered_lead]) for (const m of (html ?? '').matchAll(SRC)) add(m[1]!);
  if (card.first_visual?.src) add(card.first_visual.src);
  return [...out];
}

/** The addresses every stored card shows, deduplicated: what the media cache should hold. */
export function wantedMedia(cards: MediaCard[]): Set<string> {
  const all = new Set<string>();
  for (const c of cards) for (const u of mediaUrls(c)) all.add(u);
  return all;
}
