// The generated service worker, run in a sandbox with caches in memory and the network down (docs/local-first.md
// "Offline"): a card page never opened on this device still opens, and the media the page kept is answered.

import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { MEDIA_CACHE } from './media';
import { serviceWorkerSource } from './service-worker';

const ORIGIN = 'https://head.example';

function worker() {
  const stores = new Map<string, Map<string, Response>>();
  const keyOf = (r: Request | string) => new URL(typeof r === 'string' ? r : r.url, ORIGIN).href;
  const open = (name: string) => {
    if (!stores.has(name)) stores.set(name, new Map());
    const m = stores.get(name)!;
    return {
      match: async (r: Request | string) => m.get(keyOf(r))?.clone(),
      put: async (r: Request | string, res: Response) => void m.set(keyOf(r), res),
      addAll: async () => undefined,
      keys: async () => [...m.keys()].map((k) => new Request(k)),
      delete: async (r: Request | string) => m.delete(keyOf(r)),
    };
  };
  const listeners: Record<string, (e: unknown) => void> = {};
  const self = { location: new URL(ORIGIN), addEventListener: (t: string, f: (e: unknown) => void) => (listeners[t] = f), clients: { matchAll: async () => [] } };
  runInNewContext(serviceWorkerSource('test-build'), {
    self,
    caches: { open: async (n: string) => open(n), keys: async () => [...stores.keys()], delete: async (n: string) => stores.delete(n) },
    fetch: async () => {
      throw new TypeError('Failed to fetch');
    },
    Response,
    Request,
    Headers,
    URL,
  });
  const fetchEvent = async (path: string, headers: Record<string, string> = {}) => {
    let answer: Promise<Response> | undefined;
    listeners.fetch!({ request: new Request(ORIGIN + path, { headers }), clientId: null, respondWith: (p: Promise<Response>) => (answer = p), waitUntil: () => undefined });
    return answer;
  };
  return { open, fetchEvent };
}

describe('the service worker offline', () => {
  it('answers a card never opened here with the card page, which reads the store', async () => {
    const w = worker();
    await (await w.open('pbcp-pages')).put('/card/_', new Response('<html>card page</html>', { headers: { 'content-type': 'text/html' } }));
    const res = (await w.fetchEvent('/card/mail%3Areply%3Aabc'))!;
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('<html>card page</html>');
    expect(res.headers.get('x-pbcp-from-cache')).toBe('1');
  });

  it('fails Next.js\'s data request for such a card as a network error, so it loads the document instead', async () => {
    const w = worker();
    await (await w.open('pbcp-pages')).put('/card/_', new Response('<html>card page</html>'));
    const res = (await w.fetchEvent('/card/mail%3Areply%3Aabc?_rsc=1x2y', { rsc: '1' }))!;
    expect(res.type).toBe('error');
  });

  it('keeps the offline notice for a page it has no copy of at all', async () => {
    const res = (await worker().fetchEvent('/card/mail%3Areply%3Aabc'))!;
    expect(res.status).toBe(503);
    expect(res.headers.get('x-pbcp-offline')).toBe('1');
  });

  it('answers a diagram the page kept ahead of time from the media cache', async () => {
    const w = worker();
    await (await w.open(MEDIA_CACHE)).put('/api/me/svg/abc?h=x&theme=dark', new Response('<svg/>', { headers: { 'content-type': 'image/svg+xml' } }));
    const res = (await w.fetchEvent('/api/me/svg/abc?h=x&theme=dark'))!;
    expect(await res.text()).toBe('<svg/>');
  });
});
