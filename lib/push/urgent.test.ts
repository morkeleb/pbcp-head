// A notification is a surface that cannot collect text (RFC 0.9 §4.5 "An option that asks": such a surface "SHOULD NOT
// offer such an option directly; it opens the card in the head instead"). The head's notifications offer no actions at
// all: a tap opens the card, where the question is asked.

import { describe, expect, it } from 'vitest';
import { serviceWorkerSource } from '../pwa/service-worker';
import { urgentPayload } from './urgent';

describe('a notification for a card with an option that asks', () => {
  const card = {
    id: 'hermes:mail:reply-bo', title: 'Reply to Bo', summary: 'Bo asks for two more days.', body: '', kind: 'decision' as const, producer: 'hermes',
    actions: [{ id: 'send', label: 'Send', default: true }, { id: 'redraft', label: 'Redraft', ask: 'What should change?' }],
  };

  it('carries no actions, only the way to the card', () => {
    const p = urgentPayload(card);
    expect(p).toEqual({ title: 'Reply to Bo', body: 'Bo asks for two more days.', data: { url: '/card/hermes%3Amail%3Areply-bo' }, tag: 'pbcp-card:hermes:mail:reply-bo' });
    expect(JSON.stringify(p)).not.toContain('redraft');
  });

  it('is shown by the service worker without action buttons, and a tap opens its url', () => {
    const sw = serviceWorkerSource('test');
    const shown = sw.slice(sw.indexOf('showNotification('), sw.indexOf('}),', sw.indexOf('showNotification(')));
    expect(shown).not.toMatch(/actions/);
    expect(sw).toMatch(/notificationclick[\s\S]*openWindow\(url\)/);
  });
});
