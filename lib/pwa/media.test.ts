import { describe, expect, it } from 'vitest';
import { mediaUrls, themedSrc, wantedMedia } from './media';

describe('the media a stored card shows (offline)', () => {
  it('names each drawn diagram in both themes, as the page asks for it', () => {
    const html = '<figure class="diagram"><img class="diagram-svg" src="/api/me/svg/abc?h=head-1" alt="Plan" loading="lazy"></figure>';
    expect(mediaUrls({ rendered_html: html })).toEqual(['/api/me/svg/abc?h=head-1', '/api/me/svg/abc?h=head-1&theme=dark']);
    expect(mediaUrls({ rendered_html: html })).toEqual([themedSrc('/api/me/svg/abc?h=head-1', false), themedSrc('/api/me/svg/abc?h=head-1', true)]);
  });

  it('reads the address as the browser does (entities decoded) and a dark address as its diagram', () => {
    expect(mediaUrls({ rendered_html: '<img src="/api/me/svg/abc?h=x&amp;theme=dark">' })).toEqual(['/api/me/svg/abc?h=x', '/api/me/svg/abc?h=x&theme=dark']);
    expect(mediaUrls({ rendered_html: '<img src="/api/me/img?u=https%3A%2F%2Fa.example%2Fp.png&amp;s=sig">' })).toEqual(['/api/me/img?u=https%3A%2F%2Fa.example%2Fp.png&s=sig']);
  });

  it('leaves out data URIs and other origins, and reads the lead and the first visual too', () => {
    const card = {
      rendered_html: '<img src="data:image/png;base64,AAAA"><img src="https://elsewhere.example/x.png"><p>no image</p>',
      rendered_lead: '<img src="/api/me/svg/lead">',
      first_visual: { src: '/api/me/svg/first' },
    };
    expect(mediaUrls(card)).toEqual(['/api/me/svg/lead', '/api/me/svg/lead?theme=dark', '/api/me/svg/first', '/api/me/svg/first?theme=dark']);
    expect(mediaUrls({})).toEqual([]);
  });

  it('wants each address once across the store', () => {
    const a = { rendered_html: '<img src="/api/me/svg/same">' };
    expect([...wantedMedia([a, a, { first_visual: { src: '/api/me/svg/same' } }])]).toEqual(['/api/me/svg/same', '/api/me/svg/same?theme=dark']);
  });
});
