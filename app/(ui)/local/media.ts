'use client';

// The media the stored cards show, kept on the device (docs/local-first.md "Offline"): after each sync, every diagram the
// head drew for a stored card (both themes) and every proxied image is fetched into the service worker's media cache
// unless it is there already, and what no stored card shows any longer leaves it. The worker answers those addresses
// cache-first (lib/pwa/service-worker.ts), so offline a card shows its diagrams whether or not it was opened before.
//
// The drawings stay the head's (RFC 0.9 §3.1 "Mermaid": a head MAY pre-render fences to SVG server-side): producer
// markdown is never executed on the device (CLAUDE.md). The fence's source is in the card's HTML too
// (`.diagram-source`), so a head that one day draws on the device has what it needs.

import { MEDIA_CACHE, wantedMedia } from '../../../lib/pwa/media';
import { allCards } from './store';

/** At most this many fetches at a time: a first sync can name hundreds of drawings. */
const PARALLEL = 4;

let running: Promise<void> | null = null;

/** Fetches what the stored cards show and the cache lacks, and drops what they no longer show. Never throws. */
export function keepMedia(): Promise<void> {
  running ??= (async () => {
    try {
      await keepOnce();
    } catch {
      // the next sync tries again
    } finally {
      running = null;
    }
  })();
  return running;
}

async function keepOnce(): Promise<void> {
  if (typeof caches === 'undefined' || (typeof navigator !== 'undefined' && navigator.onLine === false)) return;
  const cards = await allCards();
  if (!cards) return;
  const wanted = wantedMedia(cards);
  const cache = await caches.open(MEDIA_CACHE);
  const held = new Set<string>();
  for (const req of await cache.keys()) {
    const u = new URL(req.url);
    const key = u.pathname + u.search;
    if (wanted.has(key)) held.add(key);
    else await cache.delete(req);
  }
  const missing = [...wanted].filter((u) => !held.has(u));
  const next = async (): Promise<void> => {
    for (let u = missing.shift(); u !== undefined; u = missing.shift()) {
      const res = await fetch(u, { credentials: 'same-origin' }).catch(() => null);
      if (res?.ok) await cache.put(u, res);
    }
  };
  await Promise.all(Array.from({ length: PARALLEL }, next));
}
