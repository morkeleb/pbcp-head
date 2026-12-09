// The web brief in a real (headless) browser against the head under test: it renders from /api/me only,
// decides through the §4.4 sheet behind the undo toast, records the visit on leaving, and sets seen_at when
// a card is opened.

import { and, eq } from 'drizzle-orm';
import puppeteer, { type Browser, type ElementHandle, type HTTPRequest, type Page } from 'puppeteer';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { cards, decisionLog, heads } from '../../db/schema';
import { mintProducerToken } from '../../lib/auth/producer';
import { startSession } from '../../lib/auth/session';
import { card, cardPath } from './cards';
import { putFoldDay } from './fold-day';
import { call, headUrl, OWNER, ownerSession, resetHead, testDb, cardRow } from './helpers';

let browser: Browser;
let page: Page;
let errors: string[];
let session: { access_token: string; device_id: string };
beforeAll(async () => {
  // The browser the head draws with, when it names one (the Docker image's /usr/bin/chromium).
  const path = process.env.PBCP_CHROMIUM_PATH;
  browser = await puppeteer.launch({
    headless: true,
    ...(path && path.startsWith('/') ? { executablePath: path } : {}),
    args: process.env.PBCP_CHROMIUM_NO_SANDBOX === '1' ? ['--no-sandbox'] : [],
  });
});
afterAll(() => browser?.close());
afterEach(() => page?.close());

const decisionCard = (title: string) => page.$(`xpath/.//article[@data-kind="decision"][contains(., "${title}")]`);
const row_ = (title: string) => page.$(`xpath/.//article[contains(@class,"update-row")][.//h4[contains(., "${title}")]]`);
const row = (id: string) => cardRow(id);
/** Clicks (or taps) an element from the middle of the screen: one at the bottom edge sits under the fixed footer. */
async function press(el: ElementHandle<Element> | null, how: 'click' | 'tap' = 'click') {
  await el!.evaluate((e) => e.scrollIntoView({ block: 'center' }));
  await el![how]();
}
async function until(check: () => Promise<boolean>, ms = 10_000) {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) if (await check()) return;
  throw new Error('timed out');
}

beforeEach(async () => {
  await resetHead();
  await call('POST', '/api/test', { body: { clock: null } });
  const goalpath = `Bearer ${await mintProducerToken(testDb(), { headId: OWNER, root: 'goalpath' })}`;
  await call('PUT', cardPath('goalpath:item:1:ship'), { auth: goalpath, body: card('goalpath:item:1:ship', {
    title: 'When should M4 ship?',
    actions: [{ id: 'ship-friday', label: 'Ship Friday', body: 'Needs sign-off.', default: true }, { id: 'ship-next', label: 'Ship next sprint' }, 'edit'],
  }) });
  await call('PUT', cardPath('goalpath:report:1'), { auth: goalpath, body: card('goalpath:report:1', { kind: 'artifact', title: 'Burndown', body: '```mermaid\npie title Burndown\n  "Done" : 3\n  "Open" : 5\n```' }) });
  await until(async () => (await row('goalpath:report:1')).renderedHtml !== null);

  const tokens = await startSession(testDb(), { headId: OWNER, identityId: null, platform: 'web', name: 'browser' });
  session = tokens;
  // A fresh browser profile per test: the service worker and its cache would otherwise carry cards from the
  // previous test's database into this one.
  const context = await browser.createBrowserContext();
  page = await context.newPage();
  // The device's zone is the head's (X-Timezone); the fixtures date cards in UTC, so the browser lives in UTC too, or the
  // two disagree on what today is for the hours around midnight.
  await page.emulateTimezone('UTC');
  page.once('close', () => void context.close().catch(() => undefined));
  await page.setViewport({ width: 390, height: 844 });
  errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await page.goto(`${headUrl()}/signin`);
  await page.evaluate((t) => localStorage.setItem('pbcp.session', JSON.stringify(t)), tokens);
});

describe('web brief', () => {
  /** What a card's source link shows: the label and host that are on its line (not clipped), left to right. */
  const shownSource = (sel: string) =>
    page.$eval(`${sel} [data-source]`, (a) => {
      const box = a.getBoundingClientRect();
      const visible = (e: Element | null) => {
        if (!e) return null;
        const r = e.getBoundingClientRect();
        return r.top >= box.top - 1 && r.bottom <= box.bottom + 1 && r.width > 0 ? { text: e.textContent!.replace(/\s*·\s*$/, ''), left: r.left } : null;
      };
      const label = visible(a.querySelector('[data-source-label]'));
      const host = visible(a.querySelector('[data-source-host]'));
      return {
        shown: [label, host].filter((x): x is { text: string; left: number } => x !== null).sort((x, y) => x.left - y.left).map((x) => x.text),
        href: a.getAttribute('href'), target: a.getAttribute('target'), rel: a.getAttribute('rel'),
        lineHeight: a.parentElement!.getBoundingClientRect().height,
      };
    });

  it('puts the source on the card’s header line as "label · host ↗", in a new tab; none without a followable source, and not in the menu', async () => {
    const goalpath = `Bearer ${await mintProducerToken(testDb(), { headId: OWNER, root: 'goalpath' })}`;
    const put = (id: string, extra: Record<string, unknown>) => call('PUT', cardPath(id), { auth: goalpath, body: card(id, extra) });
    await put('goalpath:item:2:src', { title: 'Accept GP-2?', source: { url: 'https://goalpath.example/items/GP-2', label: 'GP-2' } });
    await put('goalpath:report:2', { kind: 'artifact', title: 'Velocity', source: { url: 'https://reports.example/velocity' } });
    await put('goalpath:report:4', { kind: 'artifact', title: 'Same', source: { url: 'https://www.same.example/x', label: 'same.example' } });
    await put('goalpath:report:3', { kind: 'signal', title: 'Odd link', source: { url: 'javascript:alert(1)', label: 'Click me' } });
    await page.setViewport({ width: 1280, height: 844 }); // room for the whole line; at 360 px see the next test
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });

    const decision = (await decisionCard('Accept GP-2?'))!;
    expect(await shownSource('article[data-card="goalpath:item:2:src"]')).toEqual({
      shown: ['GP-2', 'goalpath.example'], href: 'https://goalpath.example/items/GP-2', target: '_blank', rel: 'noopener', lineHeight: expect.any(Number),
    });
    // The header is one line: the source sits beside the producer.
    expect(await decision.$eval('[data-source]', (a) => a.parentElement!.textContent)).toMatch(/^goalpath/i);
    expect(await decision.$eval('[data-source]', (a) => a.getAttribute('aria-label'))).toBe('GP-2, goalpath.example (opens in a new tab)');
    expect((await shownSource('article[data-card="goalpath:item:2:src"]')).lineHeight).toBeLessThan(24);
    expect((await shownSource('article[data-card="goalpath:report:2"]')).shown).toEqual(['reports.example']); // no label: the host
    expect((await shownSource('article[data-card="goalpath:report:4"]')).shown).toEqual(['www.same.example']); // the label is the host: once

    // No source, or one that is not http(s)/mailto (§3.1 Links): no link.
    expect(await page.$('article[data-card="goalpath:item:1:ship"] [data-source]')).toBeNull();
    expect(await page.$('article[data-card="goalpath:report:3"] [data-source]')).toBeNull();
    expect(await page.$eval('article[data-card="goalpath:report:3"]', (a) => a.textContent)).not.toContain('Click me');

    // The menu no longer offers it.
    await (await decision.$('button[aria-label^="More actions"]'))!.click();
    await page.waitForSelector('[role="menu"]');
    expect(await page.$eval('[role="menu"]', (m) => m.textContent)).not.toMatch(/Open source/);
  });

  it('at 360 px keeps the header on one line by dropping the source’s label, never its host, and never touching the title', async () => {
    const goalpath = `Bearer ${await mintProducerToken(testDb(), { headId: OWNER, root: 'goalpath' })}`;
    const label = 'A long label for the upstream tracker entry';
    await call('PUT', cardPath('goalpath:item:3:long'), { auth: goalpath, body: card('goalpath:item:3:long', { title: 'Ship the export?', labels: ['billing-revamp'], source: { url: 'https://gp.example/3', label } }) });
    await page.setViewport({ width: 360, height: 780 });
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    const article = (await decisionCard('Ship the export?'))!;
    const shown = await shownSource('article[data-card="goalpath:item:3:long"]');
    expect(shown.shown).toEqual(['gp.example']);
    // The host is whole: the labels truncate before it does (RFC 0.7 §4.1 on the same line).
    expect(await article.$eval('[data-source-host] span', (t) => t.scrollWidth <= t.clientWidth)).toBe(true);
    expect(await article.$eval('[data-labels]', (l) => l.scrollWidth > l.clientWidth)).toBe(true);
    expect(shown.lineHeight).toBeLessThan(24); // one line
    expect(await article.$eval('[data-source]', (a) => a.getBoundingClientRect().right <= a.parentElement!.getBoundingClientRect().right + 1)).toBe(true);
    expect(await article.$eval('h3', (h) => h.textContent)).toBe('Ship the export?'); // the title whole
    // Wide enough, both again.
    await page.setViewport({ width: 1280, height: 800 });
    await until(async () => (await shownSource('article[data-card="goalpath:item:3:long"]')).shown.length === 2);
  });

  it('runs no script from inside rendered card HTML: the page CSP allows its own nonce only', async () => {
    await page.goto(`${headUrl()}/card/${encodeURIComponent('goalpath:report:1')}`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('.rendered');
    // Card HTML is sanitised on the server; this stands in for markup that got past it.
    const outcome = await page.evaluate(async () => {
      const w = window as unknown as { __ran?: number };
      const violations: string[] = [];
      document.addEventListener('securitypolicyviolation', (e) => violations.push(e.violatedDirective));
      const el = document.querySelector('.rendered')!;
      el.insertAdjacentHTML('beforeend', '<img src="data:," onerror="window.__ran = 1"><a id="js" href="javascript:window.__ran = 2">x</a>');
      (document.getElementById('js') as HTMLAnchorElement).click();
      const s = document.createElement('script');
      s.textContent = 'window.__ran = 3';
      el.appendChild(s);
      await new Promise((r) => setTimeout(r, 300));
      return { ran: w.__ran ?? null, violations };
    });
    expect(outcome.ran).toBeNull();
    expect(outcome.violations.length).toBeGreaterThan(0);
    expect(outcome.violations.every((d) => d.startsWith('script-src'))).toBe(true);
    expect(errors.filter((e) => !/Content Security Policy/.test(e))).toEqual([]);
  });

  it('shows decisions and today’s updates with thumbnails, behind a strict CSP', async () => {
    const res = await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    expect(res!.headers()['content-security-policy']).toContain("img-src 'self' data:");
    const text = await page.$eval('main', (m) => m.textContent);
    expect(text).toContain('When should M4 ship?');
    expect(text).toContain('Burndown');
    const thumb = (await page.$('.update-row figure img'))!;
    await thumb.scrollIntoView();
    await page.waitForFunction((img) => (img as HTMLImageElement).naturalWidth > 0, {}, thumb);
    expect(errors).toEqual([]);
  });

  it('lays out options with bodies one under another, each its own control beside its body, the default the one primary; a tap waits behind the undo, then records it', async () => {
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    const article = (await decisionCard('When should M4 ship?'))!;
    // §4.5: every option a control on the row, in order, with no gesture first; the default the only primary.
    expect(await article.$$eval('[data-options] li', (ls) => ls.map((l) => [l.querySelector('button')!.textContent, l.querySelector('button')!.getAttribute('data-variant'), l.textContent!.includes('Needs sign-off.')]))).toEqual([
      ['Ship Friday', 'default', true], ['Ship next sprint', 'outline', false],
    ]);
    expect(await article.$$eval('[data-primary]', (bs) => bs.map((b) => b.textContent))).toEqual(['Ship Friday']);
    expect(await article.$('[role="radio"]')).toBeNull();
    expect(await article.$('xpath/.//button[contains(., "Decide") or contains(., "Choose") or contains(., "Pick")]')).toBeNull();
    // Decided from the row, without opening the card or the rest of its body.
    await (await article.$('xpath/.//button[.="Ship next sprint"]'))!.click();
    // In place: the controls give way to the choice, not yet sent, behind the undo; then to a state line (not merely
    // disabled), the card settles, the unseen dot goes; announced.
    expect(await article.$eval('[data-pending]', (e) => e.textContent)).toBe('Ship next sprint · not sent yet');
    await article.waitForSelector('.state-line');
    expect(await article.$eval('.state-line', (e) => e.textContent)).toMatch(/^Ship next sprint · \d\d:\d\d$/);
    expect(await article.$('[data-options]')).toBeNull();
    expect(await article.$('.decide-row')).toBeNull();
    await page.waitForFunction((e) => getComputedStyle(e as Element).opacity === '0.8', {}, article); // after its 150 ms fade
    expect(await article.$('[aria-label="unseen"]')).toBeNull();
    expect(await article.$('.more-body')).toBeNull();
    expect(page.url()).toBe(`${headUrl()}/brief`);
    await page.waitForFunction(() => document.querySelector('[aria-live="polite"]')?.textContent?.startsWith('Ship next sprint'));
    await until(async () => (await row('goalpath:item:1:ship')).state === 'decided');
    const [log] = await testDb().select().from(decisionLog);
    expect(log).toMatchObject({ cardId: 'goalpath:item:1:ship', decision: 'ship-next' });
    expect((await row('goalpath:item:1:ship')).seenAt).toBeNull(); // never opened
    expect(errors).toEqual([]);
  });

  it('offers Edit… only when actions has edit, and records `edited` with the text; a comment is behind a disclosure', async () => {
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    const article = (await decisionCard('When should M4 ship?'))!;
    expect(await article.$('textarea[aria-label="Comment"]')).toBeNull(); // not there until asked for
    await (await article.$('xpath/.//button[contains(., "Add a comment")]'))!.click();
    await (await article.waitForSelector('textarea[aria-label="Comment"]'))!.type('Check with Anna first.');
    await (await article.$('xpath/.//button[.="Edit…"]'))!.click();
    await (await article.waitForSelector(`textarea[id^="edit-"]`))!.type('Ship Monday instead.');
    // Clear of the fixed footer: puppeteer clicks a button already in the viewport where it is, even under it.
    await article.evaluate((a) => a.scrollIntoView({ block: 'center' }));
    await (await article.$('xpath/.//button[.="Send edit"]'))!.click();
    await article.waitForSelector('.state-line');
    await until(async () => (await row('goalpath:item:1:ship')).state === 'decided');
    expect(await row('goalpath:item:1:ship')).toMatchObject({ decision: 'edited', editedProposal: 'Ship Monday instead.', comment: 'Check with Anna first.' });
  });

  it('puts the buttons back with the error when the head refuses the decision', async () => {
    await page.setBypassServiceWorker(true); // so the page's own request can be answered here
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    await page.setRequestInterception(true);
    page.on('request', (r) => (r.method() === 'POST' && r.url().includes('/decision') ? void r.respond({ status: 422, contentType: 'application/json', body: '{"error":"invalid_decision","message":"not an option of this card"}' }) : void r.continue()));
    const article = (await decisionCard('When should M4 ship?'))!;
    await (await article.$('xpath/.//button[@data-variant="default"]'))!.click();
    await article.waitForSelector('[role="alert"]');
    expect(await article.$eval('[role="alert"]', (e) => e.textContent)).toBe('not an option of this card');
    expect(await article.$('.state-line')).toBeNull();
    expect(await article.$('xpath/.//button[@data-variant="default" and .="Ship Friday"]')).not.toBeNull();
    expect((await row('goalpath:item:1:ship')).state).toBe('open');
    expect(await page.$('[data-outbox-count]')).toBeNull(); // refused: dropped, not waiting
  });

  it('keeps a decision the head could not take (5xx) settled and waiting, and sends it when the head answers (docs/local-first.md)', async () => {
    await page.setBypassServiceWorker(true);
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    await page.setRequestInterception(true);
    let failing = true;
    page.on('request', (r) => (failing && r.method() === 'POST' && r.url().includes('/decision') ? void r.respond({ status: 503, contentType: 'application/json', body: '{"error":"internal","message":"try later"}' }) : void r.continue()));
    const article = (await decisionCard('When should M4 ship?'))!;
    await (await article.$('xpath/.//button[@data-variant="default"]'))!.click();
    await page.waitForSelector('[data-outbox-count="1"]');
    expect(await article.$('.state-line')).not.toBeNull(); // settled on the device
    expect((await row('goalpath:item:1:ship')).state).toBe('open');
    failing = false; // the next retry (1 s, then 10 s) reaches the head
    await until(async () => (await row('goalpath:item:1:ship')).state === 'decided', 20_000);
    await page.waitForFunction(() => !document.querySelector('[data-outbox-count]'));
  });

  it('leaving the brief advances the last-visit cursor; opening a card marks it seen and its visual opens full-screen', async () => {
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    await page.goto(`${headUrl()}/card/${encodeURIComponent('goalpath:report:1')}`, { waitUntil: 'networkidle0' });
    await until(async () => (await testDb().select().from(heads).where(eq(heads.id, OWNER)))[0]!.lastVisitSeq > 0);
    await until(async () => (await row('goalpath:report:1')).seenAt !== null);
    await page.click('.rendered figure img');
    await page.waitForSelector('.viewer');
    expect(await page.$eval('.viewer .caption', (e) => e.textContent)).toBe('Burndown');
    expect(errors).toEqual([]);
  });
});

describe('the brief: lead, proposal, More', () => {
  beforeEach(async () => {
    const mail = `Bearer ${await mintProducerToken(testDb(), { headId: OWNER, root: 'mail' })}`;
    await call('PUT', cardPath('mail:inbox:1'), { auth: mail, body: card('mail:inbox:1', {
      producer: 'mail', title: 'Offsite on the 14th: are you in?', actions: ['archive', 'keep'],
      body: '- **From:** Jonas\n\n> Can you confirm by Friday whether you join for both days?',
    }) });
    const hermes = `Bearer ${await mintProducerToken(testDb(), { headId: OWNER, root: 'hermes' })}`;
    await call('PUT', cardPath('hermes:gmail:anna:reply'), { auth: hermes, body: card('hermes:gmail:anna:reply', {
      producer: 'hermes', title: 'Reply to Anna re invoice timing', actions: ['approve', 'reject', 'edit'],
      body: 'Anna asks whether the September invoice can be paid on the 20th.\n\n## Evidence\n\nCash flow covers it.\n\n## Proposed reply\n\n> Hi Anna, the 20th is fine.',
    }) });
    await call('PUT', cardPath('mail:inbox:2'), { auth: mail, body: card('mail:inbox:2', {
      producer: 'mail', title: 'Invoice question', actions: ['archive', 'keep'], summary: 'Anna asks to pay on the **20th**.',
      body: 'The full mail, quoted.',
    }) });
  });

  it('shows the lead and the proposal on the card, the rest behind More, and marks seen only when More opens', async () => {
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    const reply = (await decisionCard('Reply to Anna'))!;
    expect(await reply.$eval('.lead', (e) => e.textContent)).toBe('Anna asks whether the September invoice can be paid on the 20th.');
    expect(await reply.$eval('.proposal', (e) => e.textContent)).toContain('Hi Anna, the 20th is fine.');
    expect(await reply.$('.more-body')).toBeNull();
    expect(await reply.$('[aria-label="unseen"]')).not.toBeNull();
    await new Promise((r) => setTimeout(r, 1500));
    expect((await row('hermes:gmail:anna:reply')).seenAt).toBeNull(); // the lead alone does not present the card
    await press(await reply.$('.more-trigger'));
    expect(await (await reply.waitForSelector('.more-body'))!.evaluate((e) => e.textContent)).toContain('Cash flow covers it.');
    await until(async () => (await row('hermes:gmail:anna:reply')).seenAt !== null);
    expect(await reply.$('[aria-label="unseen"]')).toBeNull();
    expect(errors).toEqual([]);
  });

  it('takes the proposal from the first heading at any level beginning "Proposal" or "Proposed", to the next of its level or higher', async () => {
    const goalpath = `Bearer ${await mintProducerToken(testDb(), { headId: OWNER, root: 'goalpath' })}`;
    await call('PUT', cardPath('goalpath:item:2:plan'), { auth: goalpath, body: card('goalpath:item:2:plan', {
      title: 'Move the review?', body: 'The review clashes with the offsite.\n\n## Evidence\n\nThe calendar.\n\n### PROPOSED plan\n\nMove it to Monday.\n\n#### Detail\n\nRoom 3 is free.\n\n### Risks\n\nNone.\n\n## Proposal\n\nNot this one: the first heading wins.',
    }) });
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    const plan = (await decisionCard('Move the review?'))!;
    const proposal = await plan.$eval('.proposal', (e) => e.textContent);
    expect(proposal).toContain('Move it to Monday.');
    expect(proposal).toContain('Room 3 is free.');
    expect(proposal).not.toContain('None.');
    expect(proposal).not.toContain('Not this one');
    await (await plan.$('.more-trigger'))!.click();
    expect(await (await plan.waitForSelector('.more-body'))!.evaluate((e) => e.textContent)).toContain('The calendar.');
  });

  it('leads with the summary, as text, when the producer gives one', async () => {
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    const mail = (await decisionCard('Invoice question'))!;
    expect(await mail.$eval('.lead', (e) => e.textContent)).toBe('Anna asks to pay on the **20th**.'); // never markdown
    expect(await mail.$eval('.lead', (e) => e.innerHTML)).not.toContain('<strong>');
  });

  it('puts the actions on the card in order: a filled primary only for a default, Dismiss quiet, Edit… only when offered', async () => {
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    const buttons = async (title: string) => (await decisionCard(title))!.$$eval('.decide-row button', (bs) => bs.map((b) => [b.textContent, b.getAttribute('data-variant')]));
    expect(await buttons('Offsite on the 14th')).toEqual([['archive', 'outline'], ['keep', 'outline'], ['Dismiss', 'ghost']]); // no default: equal weight (§4.5)
    // A string list marks no default (§4.4), `approve` included: no primary, and no bare approve.
    expect(await buttons('Reply to Anna')).toEqual([['approve', 'outline'], ['reject', 'outline'], ['Edit…', 'outline'], ['Dismiss', 'ghost']]);
    expect(await (await decisionCard('Reply to Anna'))!.$('[data-primary]')).toBeNull();
    const mail = (await decisionCard('Offsite on the 14th'))!;
    await (await mail.$('xpath/.//button[.="archive"]'))!.click();
    await mail.waitForSelector('.state-line');
    await page.waitForSelector('.toast', { hidden: true }); // the tap waited out its undo window before it was sent
    await until(async () => (await row('mail:inbox:1')).decision === 'archive');
    expect(errors).toEqual([]);
  });

  it('acknowledges a row in place: the control becomes "Acknowledged · time"', async () => {
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    const fold = (await row_('Burndown'))!;
    await (await fold.$('xpath/.//button[.="Acknowledge"]'))!.click();
    await fold.waitForSelector('.state-line');
    expect(await fold.$eval('.state-line', (e) => e.textContent)).toMatch(/^Acknowledged · \d\d:\d\d$/);
    expect(await fold.$('xpath/.//button[.="Acknowledge"]')).toBeNull();
    await page.waitForFunction(() => document.querySelector('[aria-live="polite"]')?.textContent === 'Acknowledged: Burndown');
    await until(async () => (await row('goalpath:report:1')).acknowledgedAt !== null);
  });

  it('opens today with the daily paragraph so far: each card’s title, linked to it, then its lead', async () => {
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    const brief = (await page.$('section[aria-label="Today’s brief"]'))!;
    expect(await brief.$eval('h2', (e) => e.textContent)).toBe('Today’s brief· so far today');
    const paragraph = await brief.$eval('.daily-paragraph', (e) => e.textContent);
    expect(paragraph).toMatch(/^4 decisions: /);
    expect(paragraph).toContain('Anna asks to pay on the **20th**'); // a summary, as text
    const links = await brief.$$eval('.daily-paragraph a', (as) => as.map((a) => a.getAttribute('href')));
    expect(links).toContain(`/card/${encodeURIComponent('hermes:gmail:anna:reply')}`);
    expect(links.every((h) => h!.startsWith('/card/'))).toBe(true);
    expect(paragraph).toContain('Reply to Anna re invoice timing — Anna asks whether the September invoice can be paid on the 20th');
    expect(await brief.$eval(`.daily-paragraph a[href="/card/${encodeURIComponent('hermes:gmail:anna:reply')}"]`, (a) => a.textContent)).toBe('Reply to Anna re invoice timing');
  });

  it('moves between days with a sideways swipe, anywhere on the page, a card’s buttons included, and never decides a card by it', async () => {
    const yesterday = new Date(Date.now() - 86_400_000);
    await call('POST', '/api/test', { body: { clock: yesterday.toISOString().replace(/\.\d+Z$/, 'Z') } });
    const todoist = `Bearer ${await mintProducerToken(testDb(), { headId: OWNER, root: 'todoist' })}`;
    await call('PUT', cardPath('todoist:old:1'), { auth: todoist, body: card('todoist:old:1', { producer: 'todoist', kind: 'signal', title: 'Overdue item', body: 'Past due.' }) });
    await call('POST', '/api/test', { body: { clock: null } });
    const [day, today] = [yesterday.toISOString().slice(0, 10), new Date().toISOString().slice(0, 10)];
    await page.setViewport({ width: 390, height: 844, hasTouch: true, isMobile: true });
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    await page.waitForSelector(`[data-day="${today}"]`);
    const swipe = async (sel: string, dx: number) => {
      const el = (await page.$(sel))!;
      await el.evaluate((e) => e.scrollIntoView({ block: 'center' }));
      await new Promise((r) => setTimeout(r, 200));
      const box = (await el.boundingBox())!;
      const [x, y] = [box.x + box.width / 2 - dx / 2, box.y + Math.min(box.height / 2, 200)];
      await page.touchscreen.touchStart(x, y);
      for (let i = 1; i <= 6; i++) await page.touchscreen.touchMove(x + (dx * i) / 6, y);
      await page.touchscreen.touchEnd();
    };
    const shows = (d: string) => page.waitForSelector(`main[data-brief-day="${d}"] [data-day="${d}"]`);
    // On a card, rightwards: the day before; the card is not decided.
    await swipe('article[data-card="goalpath:item:1:ship"]', 160);
    await shows(day);
    expect(await page.$eval('nav[aria-label="Week"] button[aria-pressed="true"]', (b) => b.getAttribute('aria-current'))).toBeNull();
    // Leftwards: back to today.
    await swipe(`section[data-section]:has([data-day="${day}"])`, -160);
    await shows(today);
    await new Promise((r) => setTimeout(r, 4500)); // past any undo window
    expect(await page.$('.toast')).toBeNull();
    expect((await row('goalpath:item:1:ship')).state).toBe('open');
    expect(errors).toEqual([]);
  });

  it('keeps what you are reading where it is: a decided card stays in place, in its new state, when the brief loads again, and new cards above do not push it', async () => {
    const mail = `Bearer ${await mintProducerToken(testDb(), { headId: OWNER, root: 'mail' })}`;
    for (let i = 1; i <= 6; i++) await call('PUT', cardPath(`mail:inbox:m${i}`), { auth: mail, body: card(`mail:inbox:m${i}`, { producer: 'mail', title: `Message ${i}`, actions: ['archive', 'keep'] }) });
    await page.setViewport({ width: 390, height: 700 });
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    const order = () => page.$$eval('article[data-kind="decision"]', (as) => as.map((a) => a.getAttribute('data-card')));
    const before = await order();
    // Scrolled down to the third message, and decided it.
    const target = 'article[data-card="mail:inbox:m4"]';
    await page.$eval(target, (a) => a.scrollIntoView({ block: 'center' }));
    await new Promise((r) => setTimeout(r, 300));
    const top = () => page.$eval(target, (a) => Math.round(a.getBoundingClientRect().top));
    const was = await top();
    await (await page.$(`${target} button[data-action="archive"]`))!.click();
    await page.waitForSelector(`${target} .state-line`);
    // Another card arrives (it goes to the top), and the page comes back into view: the brief loads again.
    await call('PUT', cardPath('mail:inbox:m7'), { auth: mail, body: card('mail:inbox:m7', { producer: 'mail', title: 'Message 7', actions: ['archive', 'keep'] }) });
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.waitForSelector('article[data-card="mail:inbox:m7"]');
    await new Promise((r) => setTimeout(r, 300));
    expect(await order()).toEqual(['mail:inbox:m7', ...before]); // the decided one where it was, the new one on top
    expect(await page.$eval(`${target} .state-line`, (e) => e.textContent)).toMatch(/^archive · \d\d:\d\d$/);
    expect(Math.abs((await top()) - was)).toBeLessThan(3); // and it has not moved on screen
    expect(errors).toEqual([]);
  });

  it('shows a day ahead with its cards and its schedule, an empty one saying so, as far as two weeks on', async () => {
    const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
    const cal = `Bearer ${await mintProducerToken(testDb(), { headId: OWNER, root: 'cal' })}`;
    for (const n of [3, 6]) {
      await call('PUT', cardPath(`cal:x:agenda-${n}`), { auth: cal, body: card(`cal:x:agenda-${n}`, { producer: 'cal', kind: 'artifact', title: `Agenda in ${n} days`, about: day(n) }) });
      await call('PUT', cardPath(`cal:x:meet-${n}`), { auth: cal, body: card(`cal:x:meet-${n}`, { producer: 'cal', kind: 'artifact', urgency: 'log', title: `Meeting in ${n} days`, at: `${day(n)}T10:00:00Z`, until: `${day(n)}T11:00:00Z` }) });
    }
    // Three days on: its agenda and its schedule.
    await page.goto(`${headUrl()}/brief?day=${day(3)}`, { waitUntil: 'networkidle0' });
    await page.waitForSelector(`main[data-brief-day="${day(3)}"] [data-rail-entry="cal:x:meet-3"]`);
    expect(await page.$eval(`section[data-section]:has([data-day="${day(3)}"])`, (s) => s.textContent)).toContain('Agenda in 3 days');
    // The day after, with nothing on it: shown, saying so.
    await (await page.$('[data-day-nav] button[aria-label="Next day"]'))!.click();
    await page.waitForSelector(`main[data-brief-day="${day(4)}"] [data-day="${day(4)}"]`);
    expect(await page.$eval('main', (s) => s.textContent)).toContain('Nothing set for this day yet.');
    // Two weeks on is as far as it goes.
    await page.goto(`${headUrl()}/brief?day=${day(14)}`, { waitUntil: 'networkidle0' });
    await page.waitForSelector(`main[data-brief-day="${day(14)}"]`);
    expect(await page.$eval('[data-day-nav] button[aria-label="Next day"]', (b) => (b as HTMLButtonElement).disabled)).toBe(true);
  });

  it('opens a diagram full-screen at least as wide as the screen, never smaller than its thumbnail', async () => {
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    const img = (await page.$('.update-row figure img'))!;
    await img.scrollIntoView();
    const thumb = (await img.boundingBox())!;
    await (await page.$('.update-row figure button'))!.click();
    await page.waitForSelector('.viewer .stage img');
    await page.waitForFunction(() => (document.querySelector('.viewer .stage img') as HTMLImageElement).style.width !== '');
    await new Promise((r) => setTimeout(r, 200));
    const full = (await (await page.$('.viewer .stage img'))!.boundingBox())!;
    expect(full.width).toBeGreaterThanOrEqual(390 - 1);
    expect(full.width).toBeGreaterThan(thumb.width);
    expect(errors).toEqual([]);
  });
});

describe('the brief: one day at a time', () => {
  const iso = (ms: number) => new Date(ms).toISOString();
  const dayAt = (n: number) => iso(Date.now() + n * 86_400_000).slice(0, 10);
  /** Cards received `n` days ago, through the head's clock. */
  async function earlier(n: number, count = 8) {
    await call('POST', '/api/test', { body: { clock: iso(Date.now() - n * 86_400_000).replace(/\.\d+Z$/, 'Z') } });
    const todoist = `Bearer ${await mintProducerToken(testDb(), { headId: OWNER, root: 'todoist' })}`;
    for (let i = 1; i <= count; i++) {
      await call('PUT', cardPath(`todoist:old${n}:${i}`), { auth: todoist, body: card(`todoist:old${n}:${i}`, { producer: 'todoist', kind: 'signal', title: `Overdue item ${i}`, body: `Item ${i} is past due.` }) });
    }
    await call('POST', '/api/test', { body: { clock: null } });
    return dayAt(-n);
  }
  const shownDay = () => page.$eval('main[data-brief-day]', (m) => m.getAttribute('data-brief-day'));
  const sections = () => page.$$eval('section[data-section]', (ss) => ss.map((s) => s.querySelector('[data-day]')!.getAttribute('data-day')));
  const wait = (d: string) => page.waitForSelector(`main[data-brief-day="${d}"] section[data-section] [data-day="${d}"]`);

  it('shows one day: today on load, under its heading; ‹ and › step a day, Today comes back, and the day is in the address', async () => {
    const yesterday = await earlier(1, 2);
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    expect(await shownDay()).toBe(dayAt(0));
    expect(await sections()).toEqual([dayAt(0)]); // nothing above it, nothing below
    expect(await page.$eval(`[data-day="${dayAt(0)}"]`, (h) => h.textContent)).toMatch(/^Today · /);
    // Today is always there, on the day's header line at the right; on today it does nothing.
    expect(await page.$eval('[data-day-nav] [data-today]', (b) => (b as HTMLButtonElement).disabled)).toBe(true);
    const [nav, head] = await Promise.all([page.$eval('[data-day-nav]', (n) => n.getBoundingClientRect().toJSON()), page.$eval(`[data-day="${dayAt(0)}"]`, (h) => h.getBoundingClientRect().toJSON())]);
    expect(Math.abs(nav.top + nav.height / 2 - (head.top + head.height / 2))).toBeLessThan(2);
    await (await page.$('[data-day-nav] button[aria-label="Previous day"]'))!.click();
    await wait(yesterday);
    expect(await sections()).toEqual([yesterday]);
    expect(new URL(page.url()).search).toBe(`?day=${yesterday}`);
    expect(await page.$eval(`[data-day="${yesterday}"]`, (h) => h.textContent)).toMatch(/^Yesterday · /);
    expect(await page.$eval('main', (m) => m.textContent)).toContain('Overdue item 2');
    await (await page.$('[data-day-nav] button[aria-label="Next day"]'))!.click();
    await wait(dayAt(0));
    await (await page.$('[data-day-nav] button[aria-label="Next day"]'))!.click();
    await wait(dayAt(1));
    await (await page.$('[data-day-nav] [data-today]'))!.click();
    await wait(dayAt(0));
    expect(new URL(page.url()).search).toBe('');
    expect(errors).toEqual([]);
  });

  it('goes to a day tapped on the week strip, and a week back or on with the strip’s arrows; ← and → step a day', async () => {
    await page.setViewport({ width: 1280, height: 844 });
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    const strip = (await page.$('nav[aria-label="Week"]'))!;
    const yesterday = dayAt(-1);
    const label = (d: string) => new Intl.DateTimeFormat('en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }).format(new Date(`${d}T00:00:00Z`));
    if (weekOfDay(yesterday) === weekOfDay(dayAt(0))) {
      await (await strip.$(`xpath/.//button[starts-with(@aria-label, "${label(yesterday)}")]`))!.click();
      await wait(yesterday);
    }
    const before = (await shownDay())!;
    await (await page.$('[data-week-nav] button[aria-label="Previous week"]'))!.click();
    await page.waitForFunction((d) => document.querySelector('main[data-brief-day]')!.getAttribute('data-brief-day') !== d, {}, before);
    const weekBack = (await shownDay())!;
    expect(Date.parse(`${before}T00:00:00Z`) - Date.parse(`${weekBack}T00:00:00Z`)).toBe(7 * 86_400_000); // the same weekday, a week back
    await wait(weekBack);
    expect(Date.parse(`${dayAt(0)}T00:00:00Z`) - Date.parse(`${weekBack}T00:00:00Z`)).toBeGreaterThanOrEqual(7 * 86_400_000);
    await page.keyboard.press('ArrowRight');
    await wait(dayAt(Math.round((Date.parse(`${weekBack}T00:00:00Z`) - Date.parse(`${dayAt(0)}T00:00:00Z`)) / 86_400_000) + 1));
    await page.keyboard.press('ArrowLeft');
    await wait(weekBack);
    await (await page.$('[data-week-nav] button[aria-label="Next week"]'))!.click();
    await page.waitForFunction((d) => document.querySelector('main[data-brief-day]')!.getAttribute('data-brief-day')! > d, {}, weekBack);
  });

  it('goes to today for a day that does not exist in the address, and says when an earlier day cannot be loaded', async () => {
    // Without a store (a browser that keeps none), an earlier day comes from the head, and can fail to; with one, every day
    // within retention is on the device (docs/local-first.md).
    await page.evaluateOnNewDocument(() => Object.defineProperty(window, 'indexedDB', { get() { throw new Error('no storage'); } }));
    await page.goto(`${headUrl()}/brief?day=${dayAt(0).slice(0, 8)}32`, { waitUntil: 'networkidle0' });
    await wait(dayAt(0));
    expect(errors).toEqual([]);
    const day = await earlier(3, 1);
    // The page's own requests, not the service worker's, which interception does not see.
    await page.setBypassServiceWorker(true);
    await page.setRequestInterception(true);
    const refuse = (r: HTTPRequest) => void (r.url().includes(`/api/me/cards?date=${day}`) ? r.respond({ status: 503, body: '{}' }) : r.continue());
    page.on('request', refuse);
    await page.goto(`${headUrl()}/brief?day=${day}`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('[data-day-unloaded]');
    page.off('request', refuse);
    await page.setRequestInterception(false);
    await page.setBypassServiceWorker(false);
    await (await page.$('xpath/.//*[@data-day-unloaded]//button[.="Try again"]'))!.click();
    await wait(day);
    expect(await page.$eval('main', (m) => m.textContent)).toContain('Overdue item 1');
  });

  it('comes back from a card to the same day, where it was scrolled to', async () => {
    const day = await earlier(2, 14);
    await page.setViewport({ width: 390, height: 600 });
    await page.goto(`${headUrl()}/brief?day=${day}`, { waitUntil: 'networkidle0' });
    await wait(day);
    await (await page.$('xpath/.//button[contains(., "More signals (8)")]'))!.evaluate((b) => (b as HTMLElement).click());
    await page.waitForFunction(() => document.querySelectorAll('.update-row').length === 14);
    const link = 'article[data-card="todoist:old2:3"] h4 a';
    await page.$eval(link, (a) => a.scrollIntoView({ block: 'center' }));
    await new Promise((r) => setTimeout(r, 400));
    const y = await page.evaluate(() => scrollY);
    expect(y).toBeGreaterThan(200);
    // Scrolled down, the day buttons are still on screen, on the day's header line, which is held under the masthead.
    const [nav, head] = await Promise.all([page.$eval('[data-day-nav]', (n) => n.getBoundingClientRect().toJSON()), page.$eval(`[data-day="${day}"]`, (h) => h.getBoundingClientRect().toJSON())]);
    expect(nav.top).toBeGreaterThan(0);
    expect(Math.abs(nav.top + nav.height / 2 - (head.top + head.height / 2))).toBeLessThan(2);
    const previous = await page.$eval('[data-day-nav] button[aria-label="Previous day"]', (b) => { const r = b.getBoundingClientRect(); return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === b || b.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)); });
    expect(previous).toBe(true); // nothing scrolls over it
    await (await page.$(link))!.click();
    await page.waitForSelector('[data-card-page]');
    await page.goBack({ waitUntil: 'networkidle0' });
    await wait(day);
    await page.waitForFunction((y) => Math.abs(scrollY - y) < 40, {}, y);
    expect(await shownDay()).toBe(day);
  });

  it('the week strip’s month label opens a date picker whose arrows move by month, that goes to any day of the past year and the next two weeks', async () => {
    const oldest = await earlier(100, 1);
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('[data-month]');
    const month = (d: string) => new Intl.DateTimeFormat('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${d}T00:00:00Z`));
    expect((await page.$eval('[data-month]', (b) => b.textContent))!.toLowerCase()).toContain(month(dayAt(0)).toLowerCase());
    await (await page.$('[data-month]'))!.click();
    await page.waitForSelector('[data-date-picker]');
    const ahead = dayAt(14);
    while (!(await page.$(`[data-date-picker] [data-date="${ahead}"]`))) await (await page.$('[data-date-picker] button[aria-label="Next month"]'))!.click();
    expect(await page.$eval(`[data-date-picker] [data-date="${ahead}"]`, (b) => (b as HTMLButtonElement).disabled)).toBe(false);
    while (!(await page.$(`[data-date-picker] [data-date="${oldest}"]`))) await (await page.$('[data-date-picker] button[aria-label="Previous month"]'))!.click();
    await (await page.$(`[data-date-picker] [data-date="${oldest}"]`))!.click();
    await wait(oldest);
    await page.waitForFunction(() => !document.querySelector('[data-date-picker]')); // closed on the pick
    expect(await page.$eval('main', (m) => m.textContent)).toContain('Overdue item 1');
    // A day with nothing on it: shown, saying so.
    const empty = iso(Date.parse(`${oldest}T00:00:00Z`) + 20 * 86_400_000).slice(0, 10);
    await page.goto(`${headUrl()}/brief?day=${empty}`, { waitUntil: 'networkidle0' });
    await wait(empty);
    expect(await page.$eval('main', (m) => m.textContent)).toContain('Nothing arrived this day.');
    expect(errors).toEqual([]);
  });

  it('folds updates after six behind "More signals (N)"', async () => {
    const day = await earlier(1);
    await page.goto(`${headUrl()}/brief?day=${day}`, { waitUntil: 'networkidle0' });
    await wait(day);
    expect(await page.$$eval('.update-row', (rs) => rs.length)).toBe(6);
    const more = (await page.$('xpath/.//button[contains(., "More signals (2)")]'))!;
    await more.evaluate((b) => b.scrollIntoView({ block: 'center' })); // clear of the fixed footer
    await more.click();
    await page.waitForFunction(() => document.querySelectorAll('.update-row').length === 8);
  });

  it('shows tomorrow: a card snoozed until then, or says in one line that nothing is set', async () => {
    const tomorrow = dayAt(1);
    await page.goto(`${headUrl()}/brief?day=${tomorrow}`, { waitUntil: 'networkidle0' });
    await wait(tomorrow);
    expect(await page.$eval('main', (e) => e.textContent)).toContain('Nothing set for tomorrow yet.');
    const s = await call('POST', `/api/me/cards/${encodeURIComponent('goalpath:item:1:ship')}/snooze`, { auth: `Session ${session.access_token}`, body: { preset: 'tomorrow' } });
    expect(s.status).toBe(200);
    await page.reload({ waitUntil: 'networkidle0' });
    await wait(tomorrow);
    expect(await page.$eval('main', (e) => e.textContent)).toContain('When should M4 ship?');
  });

  it('shows the swipe hint once per device, and takes it down after a few seconds', async () => {
    await page.goto(`${headUrl()}/signin`);
    await page.evaluate(() => localStorage.removeItem('pbcp.swipe-hint'));
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    const footer = () => page.$eval('footer', (f) => f.textContent ?? '');
    expect(await footer()).toContain('Swipe left for the next day');
    await page.waitForFunction(() => !document.querySelector('footer')!.textContent!.includes('Swipe left'), { timeout: 12_000 });
    await page.reload({ waitUntil: 'networkidle0' });
    expect(await footer()).not.toContain('Swipe left');
  });

  it('broadsheet: two columns, j/k move, d dismisses the focused decision after the undo window', async () => {
    await page.setViewport({ width: 1100, height: 900 });
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    expect(await page.$eval('footer', (f) => f.textContent)).toContain('j / k move · enter open · d dismiss');
    const columns = await page.$eval('section[data-section] > div.grid', (g) => getComputedStyle(g).gridTemplateColumns.split(' ').map(parseFloat));
    expect(columns[0]! / (columns[0]! + columns[1]!)).toBeGreaterThan(0.55);
    await page.keyboard.press('j');
    const focused = await page.$eval('[data-card].ring-2', (e) => e.getAttribute('data-card'));
    expect(focused).toBe('goalpath:item:1:ship');
    await page.keyboard.press('d');
    await page.waitForSelector('.toast');
    await until(async () => (await row('goalpath:item:1:ship')).decision === 'dismissed', 8000);
  });

  it('sends a dismiss still in its undo window when the person moves to another day: nothing undid it', async () => {
    await page.setViewport({ width: 1100, height: 900 });
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    await page.keyboard.press('j');
    await page.keyboard.press('d');
    await page.waitForSelector('.toast');
    await page.keyboard.press('ArrowRight');
    await wait(dayAt(1));
    await until(async () => (await row('goalpath:item:1:ship')).decision === 'dismissed', 2000); // well inside the window
  });
});

describe('an option that asks (RFC 0.9 §4.4 `ask`, §4.5 "An option that asks")', () => {
  const reply = 'hermes:mail:reply-bo';
  let hermes: string;
  beforeEach(async () => {
    hermes = `Bearer ${await mintProducerToken(testDb(), { headId: OWNER, root: 'hermes' })}`;
    await call('PUT', cardPath(reply), { auth: hermes, body: card(reply, {
      title: 'Reply to Bo about the deadline',
      body: 'Bo asks for two more days.\n\n## Proposed reply\n\nYes, Friday is fine.',
      actions: [{ id: 'send', label: 'Send', default: true }, { id: 'redraft', label: 'Redraft', ask: 'What should change?' }, 'edit'],
    }) });
    await until(async () => (await row(reply)).renderedHtml !== null);
  });
  const article = async () => (await decisionCard('Reply to Bo about the deadline'))!;
  const undo = async () => (await page.waitForSelector('xpath/.//div[contains(@class,"toast")]//button[.="Undo"]'))!.click();

  it('puts the question in front of the person with the field focused, and sends the text as the comment once the window closes', async () => {
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    const a = await article();
    // §4.5: the options stay the controls, in order, the default primary; picking one that asks records nothing yet.
    expect(await a.$$eval('.decide-row button', (bs) => bs.map((b) => [b.textContent, b.getAttribute('data-variant')]))).toEqual([['Send', 'default'], ['Redraft', 'outline'], ['Edit…', 'outline'], ['Dismiss', 'ghost']]);
    await (await a.$('[data-action="redraft"]'))!.click();
    await a.waitForSelector('[data-ask="redraft"]');
    expect(await a.$eval('[data-ask="redraft"] label', (l) => l.textContent)).toBe('What should change?');
    expect(await page.evaluate(() => document.activeElement?.closest('[data-ask]') !== null && document.activeElement?.tagName === 'TEXTAREA')).toBe(true);
    expect(await a.$eval('[data-ask="redraft"]', (d) => [...d.querySelectorAll('button')].map((b) => b.textContent))).toEqual(['Redraft', 'Redraft without a note', 'Back']);
    expect(await a.$eval('.comment', (c) => getComputedStyle(c).display)).toBe('none'); // not behind the disclosure: the field is the question's
    expect(await page.$('.toast')).toBeNull(); // nothing waits yet: the window starts at the send
    await page.keyboard.type('Shorter, and offer Thursday.');
    await (await a.$('[data-ask-send]'))!.click();
    expect(await a.$eval('[data-pending]', (e) => e.textContent)).toBe('Redraft · not sent yet');
    await new Promise((r) => setTimeout(r, 2000));
    expect((await row(reply)).state).toBe('open');
    await until(async () => (await row(reply)).decision === 'redraft', 8000);
    expect(await row(reply)).toMatchObject({ decision: 'redraft', comment: 'Shorter, and offer Thursday.' });
    expect(errors).toEqual([]);
  });

  it('sends the option without a comment from "without a note": the text stays optional', async () => {
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    const a = await article();
    await (await a.$('[data-action="redraft"]'))!.click();
    await page.keyboard.type('never sent');
    await (await a.$('[data-ask-bare]'))!.click();
    await until(async () => (await row(reply)).decision === 'redraft', 8000);
    expect((await row(reply)).comment ?? null).toBeNull();
  });

  it('returns to the question with the text kept when the person presses Undo, and sends nothing', async () => {
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    const a = await article();
    await (await a.$('[data-action="redraft"]'))!.click();
    await page.keyboard.type('Warmer.');
    await (await a.$('[data-ask-send]'))!.click();
    await undo();
    await a.waitForSelector('[data-ask="redraft"] textarea');
    expect(await a.$eval('[data-ask="redraft"] textarea', (t) => (t as HTMLTextAreaElement).value)).toBe('Warmer.');
    await new Promise((r) => setTimeout(r, 4500));
    expect((await row(reply)).state).toBe('open');
    // Back to the options: the controls as they were.
    await (await a.$('[data-ask-back]'))!.click();
    expect(await a.$$eval('.decide-row button', (bs) => bs.map((b) => b.textContent))).toEqual(['Send', 'Redraft', 'Edit…', 'Dismiss']);
  });

  it('asks on the card page too, and for a task’s listed action', async () => {
    const todo = `Bearer ${await mintProducerToken(testDb(), { headId: OWNER, root: 'todo' })}`;
    await call('PUT', cardPath('todo:task:dentist'), { auth: todo, body: card('todo:task:dentist', { kind: 'task', title: 'Call the dentist', actions: [{ id: 'reschedule', label: 'Reschedule', ask: 'To when?' }] }) });
    await page.goto(`${headUrl()}/card/${encodeURIComponent(reply)}`, { waitUntil: 'networkidle0' });
    await (await page.waitForSelector('[data-action="redraft"]'))!.click();
    await page.waitForSelector('[data-ask="redraft"]');
    await page.goto(`${headUrl()}/card/${encodeURIComponent('todo:task:dentist')}`, { waitUntil: 'networkidle0' });
    await (await page.waitForSelector('[data-action="reschedule"]'))!.click();
    expect(await page.$eval('[data-ask="reschedule"] label', (l) => l.textContent)).toBe('To when?');
    await page.keyboard.type('Next Tuesday');
    await (await page.$('[data-ask-send]'))!.click();
    await until(async () => (await row('todo:task:dentist')).decision === 'reschedule', 8000);
    expect((await row('todo:task:dentist')).comment).toBe('Next Tuesday');
  });
});

describe('a tap waits behind the undo (a decided card is locked, RFC 0.9 §6)', () => {
  const ship = 'goalpath:item:1:ship';
  const toastUndo = async () => (await page.waitForSelector('xpath/.//div[contains(@class,"toast")]//button[.="Undo"]'))!.click();

  it('sends nothing until the window closes, says what waits, then records it', async () => {
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    const article = (await decisionCard('When should M4 ship?'))!;
    const posts: string[] = [];
    page.on('request', (r) => void (r.method() === 'POST' && r.url().includes('/decision') && posts.push(r.url())));
    const at = Date.now();
    await (await article.$('xpath/.//button[.="Ship next sprint"]'))!.click();
    expect(await article.$eval('[data-pending]', (e) => e.textContent)).toBe('Ship next sprint · not sent yet');
    expect(await page.$eval('.toast', (e) => e.textContent)).toBe('Ship next sprint: When should M4 ship?Undo');
    expect(await article.$('.state-line')).toBeNull();
    expect(await article.$('.decide-row')).toBeNull();
    await page.waitForFunction(() => document.querySelector('[aria-live="polite"]')?.textContent === 'Ship next sprint: When should M4 ship?. Undo within four seconds.');
    await new Promise((r) => setTimeout(r, 2500));
    expect(posts).toEqual([]);
    expect((await row(ship)).state).toBe('open');
    await article.waitForSelector('.state-line');
    expect(Date.now() - at).toBeGreaterThanOrEqual(3900);
    expect(await article.$('[data-pending]')).toBeNull();
    await until(async () => (await row(ship)).decision === 'ship-next');
    expect(posts).toHaveLength(1);
    expect(errors).toEqual([]);
  });

  it('records nothing when Undo is pressed, and gives the controls back', async () => {
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    const article = (await decisionCard('When should M4 ship?'))!;
    const posts: string[] = [];
    page.on('request', (r) => void (r.method() === 'POST' && r.url().includes('/decision') && posts.push(r.url())));
    await (await article.$('[data-action="dismissed"]'))!.click();
    await toastUndo();
    await page.waitForFunction(() => document.querySelector('[aria-live="polite"]')?.textContent === 'Undone');
    expect(await article.$('[data-pending]')).toBeNull();
    expect(await article.$('.decide-row')).not.toBeNull();
    await new Promise((r) => setTimeout(r, 4500)); // past the window
    expect(posts).toEqual([]);
    expect(await testDb().select().from(decisionLog).where(and(eq(decisionLog.headId, OWNER), eq(decisionLog.cardId, ship)))).toEqual([]);
    expect((await row(ship)).state).toBe('open');
    expect(await article.$('.state-line')).toBeNull();
  });

  it('a second tap while one waits sends the first at once, and the second waits in its place', async () => {
    const goalpath = `Bearer ${await mintProducerToken(testDb(), { headId: OWNER, root: 'goalpath' })}`;
    await call('PUT', cardPath('goalpath:item:2:scope'), { auth: goalpath, body: card('goalpath:item:2:scope', { title: 'Cut the export feature?' }) });
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    await (await (await decisionCard('When should M4 ship?'))!.$('xpath/.//button[.="Ship Friday"]'))!.click();
    await (await (await decisionCard('Cut the export feature?'))!.$('[data-action="reject"]'))!.click();
    await until(async () => (await row(ship)).decision === 'ship-friday', 2000); // well inside the first's window
    expect(await page.$$eval('.toast', (ts) => ts.map((t) => t.textContent))).toEqual(['reject: Cut the export feature?Undo']);
    expect((await row('goalpath:item:2:scope')).state).toBe('open');
    await until(async () => (await row('goalpath:item:2:scope')).decision === 'reject', 8000);
  });

  it('sends a tap still in its window when the card leaves the screen: nothing undid it', async () => {
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    const article = (await decisionCard('When should M4 ship?'))!;
    await (await article.$('xpath/.//button[.="Ship Friday"]'))!.click();
    await page.waitForSelector('.toast');
    await (await article.$('h3 a'))!.click(); // the card page: the brief's card leaves the screen
    await page.waitForFunction(() => location.pathname.startsWith('/card/'));
    await until(async () => (await row(ship)).decision === 'ship-friday', 2000);
  });

  it('drops a tap whose window closes after the connection dropped, on a device with no store to keep it', async () => {
    const other = await page.browserContext().newPage();
    await other.emulateTimezone('UTC');
    await other.evaluateOnNewDocument(() => {
      Object.defineProperty(window, 'indexedDB', { get() { throw new Error('no storage'); } });
    });
    await other.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    const article = (await other.$('xpath/.//article[@data-kind="decision"][contains(., "When should M4 ship?")]'))!;
    await (await article.$('xpath/.//button[.="Ship Friday"]'))!.click();
    await other.waitForSelector('.toast');
    await other.setOfflineMode(true);
    const worker = await other.browserContext().targets().find((t) => t.type() === 'service_worker')?.createCDPSession();
    await worker?.send('Network.enable');
    await worker?.send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    await other.waitForFunction(() => /Not sent: you’re offline/.test(document.body.innerText), { timeout: 10_000 });
    expect((await row(ship)).state).toBe('open');
    await other.setOfflineMode(false);
    await worker?.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    await new Promise((r) => setTimeout(r, 1500));
    expect((await row(ship)).state).toBe('open'); // dropped, not kept for later
    await other.close();
  });
});

/** The Monday of `date`'s week, for tests that tap the week strip. */
function weekOfDay(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}

describe('a day’s schedule (RFC 0.8 §4.5, §8)', () => {
  const owner = () => `Session ${session.access_token}`;
  /** Today's local date (the test head and browser are on UTC) at HH:MM, as a §2 timestamp. */
  const todayAt = (hhmm: string) => `${new Date().toISOString().slice(0, 10)}T${hhmm}:00Z`;
  const put = async (root: string, id: string, extra: Record<string, unknown>) => {
    const auth = `Bearer ${await mintProducerToken(testDb(), { headId: OWNER, root, ceiling: 'immediate' })}`;
    expect((await call('PUT', cardPath(id), { auth, body: card(id, { producer: root, ...extra }) })).status).toBeLessThan(300);
  };
  const today = () => `section[data-section]:has([data-day="${new Date().toISOString().slice(0, 10)}"])`;
  const row_db = row;

  it('shows a decision with `at` once, on its row with its controls, and once on the schedule as a marker that links to it', async () => {
    await put('cal', 'cal:work:review', { title: 'Move the design review?', summary: 'It clashes with the offsite call.', at: todayAt('15:00'), until: todayAt('15:30'), actions: [{ id: 'move', label: 'Move it', default: true }, { id: 'keep', label: 'Keep it' }] });
    await page.setViewport({ width: 1280, height: 900 });
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    await page.waitForSelector(`${today()} [data-schedule] [data-marker="cal:work:review"]`);
    expect(await page.$$eval('article[data-card="cal:work:review"]', (as) => as.length)).toBe(1);
    expect(await page.$eval('article[data-card="cal:work:review"] [data-card-time]', (t) => t.textContent)).toBe('15:00–15:30');
    const marker = (await page.$('[data-marker="cal:work:review"]'))!;
    expect(await marker.evaluate((a) => a.getAttribute('href'))).toBe('#brief-cal:work:review');
    expect(await marker.evaluate((a) => a.textContent)).toBe('15:00–15:30Move the design review?'); // one line: time · title
    expect(await page.$$eval('[data-schedule] button, [data-schedule] article', (es) => es.length)).toBe(0);
    expect(await page.$eval('[data-schedule]', (d) => d.textContent)).not.toContain('It clashes with the offsite call.');
    await marker.click();
    await page.waitForFunction(() => document.activeElement?.id === 'brief-cal:work:review');
    expect(errors).toEqual([]);
  });

  it('lays the day’s timed cards on the schedule: every producer, log included, a bar to `until`, a point without, coloured by producer', async () => {
    await put('cal', 'cal:work:long', { kind: 'artifact', urgency: 'log', title: 'Workshop', at: todayAt('10:00'), until: todayAt('12:00') });
    await put('cal', 'cal:work:short', { kind: 'artifact', urgency: 'log', title: 'Call', at: todayAt('14:00'), until: todayAt('14:30') });
    await put('todoist', 'todoist:task:due', { kind: 'signal', title: 'Invoice due', at: todayAt('17:00') });
    await put('todoist', 'todoist:task:untimed', { kind: 'signal', title: 'No time on this one' });
    await page.setViewport({ width: 1280, height: 900 });
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    await page.waitForSelector(`${today()} [data-rail-entry="todoist:task:due"]`);
    await (await page.$(`${today()} button[data-schedule-mode="timeline"]`))!.click();
    await page.waitForSelector(`${today()} [data-rail]`);
    const rail = await page.$$eval(`${today()} [data-rail-entry]`, (es) => es.map((e) => {
      const bar = e.querySelector(':scope > span[aria-hidden]') as HTMLElement;
      return { id: e.getAttribute('data-rail-entry'), span: e.hasAttribute('data-span'), height: Math.round(bar.getBoundingClientRect().height), colour: getComputedStyle(bar).backgroundColor };
    }));
    expect(rail.map((e) => e.id)).toEqual(['cal:work:long', 'cal:work:short', 'todoist:task:due']); // by `at`; none without one
    expect(rail[0]!.height).toBe(rail[1]!.height * 4); // two hours against half an hour
    expect(rail[2]!.span).toBe(false); // a point
    expect(rail[0]!.colour).toBe(rail[1]!.colour);
    expect(rail[0]!.colour).not.toBe(rail[2]!.colour);
    expect(await page.$$eval(`${today()} [data-legend] [data-legend-producer]`, (ls) => ls.map((l) => l.getAttribute('data-legend-producer')))).toEqual(['cal', 'todoist']);
    // Timed artifacts and signals have no row of their own: the schedule is where they are; their entries open in place.
    expect(await page.$('article[data-card="cal:work:long"]')).toBeNull();
    expect(await page.$('article[data-card="todoist:task:due"]')).toBeNull();
    expect(await page.$('[data-rail-entry="cal:work:long"] button[data-schedule-row]')).not.toBeNull();
    expect(await page.$('[data-rail-entry="todoist:task:due"] [data-change]')).not.toBeNull(); // a signal: the change mark
  });

  it('shows a card with `at` once in its day: an artifact or signal on the schedule only, an open decision as a card and a marker; cards without `at` as before', async () => {
    await put('cal', 'cal:occ:standup', { kind: 'artifact', urgency: 'log', title: 'Standup', at: todayAt('09:15'), until: todayAt('09:30') });
    await put('cal', 'cal:occ:review', { kind: 'artifact', title: 'Design review', summary: 'Room 3.', at: todayAt('11:00'), until: todayAt('12:00') });
    await put('cal', 'cal:chg:moved', { kind: 'signal', urgency: 'immediate', title: 'Moved: Call with Anna now at 16:00', at: todayAt('16:00'), until: todayAt('16:30') });
    await put('cal', 'cal:dec:table', { title: 'Keep the table?', at: todayAt('19:00'), actions: [{ id: 'keep', label: 'Keep it', default: true }, { id: 'release', label: 'Release it' }] });
    await page.setViewport({ width: 1280, height: 900 });
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    await page.waitForSelector(`${today()} [data-rail-entry="cal:dec:table"]`);
    const where = (id: string) => page.evaluate((id) => ({
      rows: document.querySelectorAll(`article[data-card="${id}"]`).length,
      schedule: document.querySelectorAll(`[data-schedule] [data-rail-entry="${id}"]`).length,
      marker: document.querySelectorAll(`[data-schedule] [data-marker="${id}"]`).length,
    }), id);
    expect(await where('cal:occ:standup')).toEqual({ rows: 0, schedule: 1, marker: 0 }); // a log occurrence
    expect(await where('cal:occ:review')).toEqual({ rows: 0, schedule: 1, marker: 0 }); // a brief artifact with `at`: not in Updates
    expect(await where('cal:chg:moved')).toEqual({ rows: 0, schedule: 1, marker: 0 }); // a signal with `at`: not in Signals
    expect(await where('cal:dec:table')).toEqual({ rows: 1, schedule: 1, marker: 1 }); // the card among the decisions, a marker here
    expect(await where('goalpath:report:1')).toEqual({ rows: 1, schedule: 0, marker: 0 }); // no `at`: an update, as before
    expect(await where('goalpath:item:1:ship')).toEqual({ rows: 1, schedule: 0, marker: 0 });
    // Only cal is on the schedule: no legend for one producer.
    expect(await page.$(`${today()} [data-legend]`)).toBeNull();
  });

  it('opens a schedule row in place: lead, source, thread, menu, Acknowledge, which records acknowledged_at', async () => {
    await put('cal', 'cal:day:agenda', { kind: 'artifact', thread: 'day', title: 'Today: 1 event' });
    await put('cal', 'cal:occ:review', { kind: 'artifact', thread: 'day', title: 'Design review', summary: 'Room 3, second floor.', at: todayAt('11:00'), until: todayAt('12:00'), source: { url: 'https://calendar.example/e/1', label: 'Calendar' } });
    await page.setViewport({ width: 360, height: 800, isMobile: true, hasTouch: true });
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    const row = `${today()} [data-rail-entry="cal:occ:review"]`;
    await page.waitForSelector(row);
    expect(await page.$eval(`${row} [data-schedule-row]`, (b) => [b.textContent, Math.round(b.getBoundingClientRect().height)])).toEqual(['11:00–12:00Design review', expect.any(Number)]);
    expect((await page.$eval(`${row} [data-schedule-row]`, (b) => b.getBoundingClientRect().height))).toBeLessThan(30); // one line
    expect(await page.$(`${row} [data-schedule-detail]`)).toBeNull();
    await press(await page.$(`${row} [data-schedule-row]`), 'tap');
    const detail = `${row} [data-schedule-detail]`;
    await page.waitForSelector(detail);
    expect(await page.$eval(`${detail} .lead`, (l) => l.textContent)).toBe('Room 3, second floor.');
    expect(await page.$eval(`${detail} [data-source]`, (a) => a.getAttribute('href'))).toBe('https://calendar.example/e/1');
    expect(await page.$eval(detail, (d) => d.textContent)).toContain('1 earlier in this thread');
    expect(await page.$(`${detail} button[aria-label^="More actions"]`)).not.toBeNull();
    await press(await page.$(`xpath/.//*[@data-schedule-detail="cal:occ:review"]//button[.="Acknowledge"]`), 'tap');
    await page.waitForFunction((sel) => document.querySelector(sel)?.textContent?.startsWith('Acknowledged · '), {}, `${detail} .state-line`);
    await until(async () => (await row_db('cal:occ:review')).acknowledgedAt !== null);
    expect(errors).toEqual([]);
  });

  it('leaves a cancelled occurrence off the schedule: the signal that superseded it is there, at its time', async () => {
    await put('cal', 'cal:occ:talk', { kind: 'artifact', urgency: 'log', title: 'Tech talk', at: todayAt('11:00'), until: todayAt('12:00') });
    await put('cal', 'cal:occ:talk:cancelled', { kind: 'signal', title: 'Cancelled: Tech talk 11:00', supersedes: 'cal:occ:talk', at: todayAt('11:00') });
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    await page.waitForSelector(`${today()} [data-rail-entry="cal:occ:talk:cancelled"]`);
    expect(await page.$(`[data-rail-entry="cal:occ:talk"]`)).toBeNull();
    expect(await page.$('article[data-card="cal:occ:talk:cancelled"]')).toBeNull();
  });

  it('lists the schedule as an agenda, no free time between, and toggles to the timeline that shows it; remembered on the device', async () => {
    await put('cal', 'cal:work:early', { kind: 'artifact', urgency: 'log', title: 'Early call', at: todayAt('08:30'), until: todayAt('09:00') });
    await put('cal', 'cal:work:late', { kind: 'artifact', urgency: 'log', title: 'Evening routine', at: todayAt('22:00'), until: todayAt('22:30') });
    await page.setViewport({ width: 1280, height: 900 });
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    const schedule = `${today()} [data-schedule]`;
    await page.waitForSelector(`${schedule} [data-agenda]`);
    // The agenda: in time order, one right under the other, whatever the hours between them.
    const gap = () => page.$eval(schedule, (s) => {
      const [a, b] = [...s.querySelectorAll('[data-rail-entry]')].map((e) => e.getBoundingClientRect());
      return Math.round(b!.top - a!.bottom);
    });
    expect(await page.$$eval(`${schedule} [data-rail-entry]`, (es) => es.map((e) => e.getAttribute('data-rail-entry')))).toEqual(['cal:work:early', 'cal:work:late']);
    expect(await gap()).toBeLessThan(12);
    expect(await page.$eval(`${today()} button[data-schedule-mode="agenda"]`, (b) => b.getAttribute('aria-pressed'))).toBe('true');
    // The timeline: thirteen hours apart.
    await (await page.$(`${today()} button[data-schedule-mode="timeline"]`))!.click();
    await page.waitForSelector(`${schedule} [data-rail]`);
    expect(await gap()).toBeGreaterThan(500);
    // Every day follows, and the choice stays on this device.
    await page.reload({ waitUntil: 'networkidle0' });
    await page.waitForSelector(`${schedule} [data-rail]`);
    expect(await page.evaluate(() => localStorage.getItem('pbcp.schedule'))).toBe('timeline');
    await (await page.$(`${today()} button[data-schedule-mode="agenda"]`))!.click();
    await page.waitForSelector(`${schedule} [data-agenda]`);
    expect(await page.evaluate(() => localStorage.getItem('pbcp.schedule'))).toBeNull();
    expect(errors).toEqual([]);
  });

  it('puts the schedule above the updates and signals: in the right column on a wide screen, after the decisions on a phone', async () => {
    await put('cal', 'cal:work:standup', { kind: 'artifact', urgency: 'log', title: 'Standup', at: todayAt('09:15'), until: todayAt('09:30') });
    const order = () => page.$eval(today(), (s) => {
      const box = (sel: string) => s.querySelector(sel)!.getBoundingClientRect();
      const d = box('article[data-kind="decision"]');
      const r = box('[data-schedule]');
      const u = box('article.update-row');
      return { scheduleAboveUpdates: r.bottom <= u.top, besideDecisions: r.left >= d.right, belowDecisions: r.top >= d.bottom };
    });
    await page.setViewport({ width: 1280, height: 900 });
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    await page.waitForSelector(`${today()} [data-rail-entry="cal:work:standup"]`);
    expect(await order()).toEqual({ scheduleAboveUpdates: true, besideDecisions: true, belowDecisions: false });
    await page.setViewport({ width: 390, height: 844 });
    await page.reload({ waitUntil: 'networkidle0' });
    await page.waitForSelector(`${today()} [data-rail-entry="cal:work:standup"]`);
    expect(await order()).toEqual({ scheduleAboveUpdates: true, besideDecisions: false, belowDecisions: true });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  });

  it('shows what a card wants, its producer, labels and time, and never the names of the kinds', async () => {
    await put('hermes', 'hermes:x:labelled', { title: 'Labelled', summary: 'Two labels.', labels: ['alpha', 'zeta'] });
    await page.setViewport({ width: 1280, height: 844 });
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    const metas = await page.$$eval('[data-meta]', (ms) => ms.map((m) => m.textContent ?? ''));
    expect(metas.length).toBeGreaterThan(2);
    for (const m of metas) expect(m).not.toMatch(/decision|signal|artifact/i);
    expect(metas.find((m) => m.startsWith('hermes'))).toMatch(/^hermes·alpha · zeta·\d\d:\d\d·decide$/);
    expect(await page.$eval('article[data-card="goalpath:report:1"] [data-wants]', (w) => w.textContent)).toBe('acknowledge');
  });

  it('pairs a decided card with the later card that references it: "Approved · 08:02 · Sent: … 08:11"', async () => {
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    await call('POST', '/api/test', { body: { clock: `${yesterday}T08:00:00Z` } });
    await put('hermes', 'hermes:gmail:anna', { title: 'Reply to Anna', thread: 'anna' });
    await call('POST', '/api/test', { body: { clock: `${yesterday}T08:02:00Z` } });
    expect((await call('POST', `/api/me/cards/${encodeURIComponent('hermes:gmail:anna')}/decision`, { auth: owner(), body: { decision: 'approve' } })).status).toBe(200);
    await call('POST', '/api/test', { body: { clock: `${yesterday}T08:11:00Z` } });
    await put('hermes', 'hermes:gmail:anna:sent', { kind: 'artifact', urgency: 'log', thread: 'anna', references: ['hermes:gmail:anna'], title: 'Sent: Re: invoice timing' });
    await call('POST', '/api/test', { body: { clock: null } });
    await page.goto(`${headUrl()}/brief?day=${yesterday}`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('article[data-card="hermes:gmail:anna"] [data-paired]');
    expect(await page.$eval('article[data-card="hermes:gmail:anna"] .state-line', (s) => s.textContent)).toBe('Approved · 08:02 · Sent: Re: invoice timing 08:11');
  });
});

describe('labels and a card’s day (RFC 0.7)', () => {
  async function seed() {
    const hermes = `Bearer ${await mintProducerToken(testDb(), { headId: OWNER, root: 'hermes', ceiling: 'immediate' })}`;
    const put = (id: string, extra: Record<string, unknown>) => call('PUT', cardPath(id), { auth: hermes, body: card(id, extra) });
    await put('hermes:x:alpha-d', { title: 'Alpha decision', summary: 'About alpha.', labels: ['alpha', 'zeta'] });
    await put('hermes:x:beta-d', { title: 'Beta decision', summary: 'About beta.', labels: ['beta'] });
    await put('hermes:x:alpha-u', { kind: 'artifact', title: 'Alpha update', summary: 'An alpha report.', labels: ['alpha'] });
    await put('hermes:x:beta-s', { kind: 'signal', title: 'Beta signal', summary: 'A beta alert.', labels: ['beta'] });
  }
  const titles = (sel: string) => page.$$eval(sel, (as) => as.map((a) => a.querySelector('h3, h4')?.textContent?.trim() ?? ''));
  const today = () => page.$('xpath/.//section[@data-section][.//h2[starts-with(., "Today")]]');

  it('shows labels on the card header in the producer’s order', async () => {
    await seed();
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    expect(await page.$eval('article[data-card="hermes:x:alpha-d"] [data-labels]', (l) => l.textContent)).toBe('alpha · zeta');
    expect(await page.$eval('article[data-card="hermes:x:alpha-d"] [data-labels]', (l) => l.parentElement!.textContent)).toMatch(/^hermes·alpha · zeta/i);
  });

  it('filters by label: decisions, updates, signals and the daily paragraph all narrow; remembered on the device; cleared', async () => {
    await seed();
    await page.setViewport({ width: 1280, height: 844 }); // the filter as a button with its chip (a phone has the icon)
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    const section = (await today())!;
    expect(await section.$$eval('[data-card]', (cs) => cs.length)).toBeGreaterThanOrEqual(5); // goalpath's two + the four above
    // The filter lists the labels on the loaded days, with counts.
    await (await page.$('[data-label-filter] button'))!.click();
    await page.waitForSelector('[data-label="alpha"]');
    expect(await page.$$eval('[role="menuitemcheckbox"][data-label]', (is) => is.map((i) => i.textContent))).toEqual(['alpha2', 'beta2', 'zeta1']);
    await (await page.$('[data-label="alpha"]'))!.click();
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('article[data-card="hermes:x:beta-d"]'));

    const shown = async () => ({
      decisions: await titles('section[data-section] article[data-kind="decision"]'),
      rows: await titles('section[data-section] article.update-row'),
      paragraph: await page.$eval('.daily-paragraph', (p) => [...p.querySelectorAll('a')].map((a) => a.textContent)),
      text: await page.$eval('.daily-paragraph', (p) => p.textContent),
    });
    let s = await shown();
    expect(s.decisions).toEqual(['Alpha decision']);
    expect(s.rows).toEqual(['Alpha update']);
    expect(s.paragraph).toEqual(['Alpha decision']); // the paragraph keeps only alpha's entries
    expect(s.text).toMatch(/^1 decision: Alpha decision — About alpha\.$/);
    expect(await page.$eval('[data-label-chip]', (c) => c.textContent)).toBe('alpha');

    // Remembered on this device.
    await page.reload({ waitUntil: 'networkidle0' });
    await page.waitForSelector('[data-label-chip]');
    s = await shown();
    expect(s.decisions).toEqual(['Alpha decision']);

    // Two labels: either.
    await (await page.$('[data-label-filter] button'))!.click();
    await (await page.waitForSelector('[data-label="beta"]'))!.click();
    await page.keyboard.press('Escape');
    await page.waitForSelector('article[data-card="hermes:x:beta-s"]');
    s = await shown();
    expect(s.decisions.sort()).toEqual(['Alpha decision', 'Beta decision']);
    expect(s.rows.sort()).toEqual(['Alpha update', 'Beta signal']);
    expect(await page.$eval('[data-label-chip]', (c) => c.textContent)).toBe('alpha +1');

    // Cleared: everything back.
    await (await page.$('[data-label-clear]'))!.click();
    await page.waitForSelector('article[data-card="goalpath:item:1:ship"]');
    expect(await page.$('[data-label-chip]')).toBeNull();
    expect(await page.evaluate(() => localStorage.getItem('pbcp.labels'))).toBeNull();
    expect(errors).toEqual([]);
  });

  it('puts the label filter first among the masthead’s tools, as an icon on a phone, and not at all with no labels', async () => {
    await page.setViewport({ width: 1280, height: 844 });
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('[data-day]');
    expect(await page.$('[data-label-filter]')).toBeNull(); // the fixtures carry no labels
    await seed();
    await page.reload({ waitUntil: 'networkidle0' });
    await page.waitForSelector('[data-masthead-page-tools] [data-label-filter]');
    const place = await page.evaluate(() => {
      const filter = document.querySelector('[data-label-filter]')!.getBoundingClientRect();
      const search = document.querySelector('[data-masthead] button[aria-label="Search"]')!.getBoundingClientRect();
      const button = document.querySelector('[data-label-filter] button')!.getBoundingClientRect();
      return {
        beforeSearch: filter.right <= search.left, sameLine: Math.abs((filter.top + filter.bottom) / 2 - (search.top + search.bottom) / 2) < 4, inRow: !!document.querySelector('[data-masthead-row] [data-label-filter]'),
        // The masthead's small control size: 24 px tall.
        small: Math.round(button.height) === 24,
      };
    });
    expect(place).toEqual({ beforeSearch: true, sameLine: true, inRow: false, small: true });
    await page.setViewport({ width: 360, height: 800, isMobile: true, hasTouch: true });
    await page.reload({ waitUntil: 'networkidle0' });
    await page.waitForSelector('[data-label-filter] button[aria-label="Filter by label"]');
    expect(await page.$eval('[data-label-filter]', (f) => f.textContent)).toBe(''); // an icon
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
    const tools = await page.$$eval('[data-masthead-shared="tools"] > *, [data-masthead-page-tools] > *', (es) => es.map((e) => Math.round(e.getBoundingClientRect().right)).filter((r) => r > 0));
    expect(Math.max(...tools)).toBeLessThanOrEqual(360);
  });

  it('marks a decision about a later day under today with its day, and puts a card about tomorrow on tomorrow', async () => {
    const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
    const cal = `Bearer ${await mintProducerToken(testDb(), { headId: OWNER, root: 'cal' })}`;
    await call('PUT', cardPath('cal:x:agenda'), { auth: cal, body: card('cal:x:agenda', { producer: 'cal', kind: 'artifact', title: 'Tomorrow’s agenda', about: day(1) }) });
    await call('PUT', cardPath('cal:x:table'), { auth: cal, body: card('cal:x:table', { producer: 'cal', title: 'Keep the table?', about: day(3) }) });
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('xpath/.//section[@data-section][.//h2[starts-with(., "Today")]]');
    const today = await page.$('xpath/.//section[@data-section][.//h2[starts-with(., "Today")]]//article[@data-card="cal:x:table"]');
    const label = new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }).formatToParts(new Date(`${day(3)}T00:00:00Z`));
    const p = (t: string) => label.find((x) => x.type === t)!.value;
    expect(await today!.$eval('[data-for-day]', (f) => f.textContent)).toBe(`· for ${p('weekday')} ${p('day')} ${p('month')}`);
    expect(await page.$('xpath/.//section[@data-section][.//h2[starts-with(., "Today")]]//article[@data-card="cal:x:agenda"]')).toBeNull();
    // Tomorrow, a day on: its agenda.
    await (await page.$('[data-day-nav] button[aria-label="Next day"]'))!.click();
    await page.waitForSelector('xpath/.//section[@data-section][.//h2[starts-with(., "Tomorrow")]]');
    expect(await titles('xpath/.//section[@data-section][.//h2[starts-with(., "Tomorrow")]]//article')).toEqual(['Tomorrow’s agenda']);
  });
});

describe('no horizontal overflow', () => {
  it('keeps every card on the screen at phone widths, however long its words: the page never gets wider than the device', async () => {
    const hermes = `Bearer ${await mintProducerToken(testDb(), { headId: OWNER, root: 'hermes', ceiling: 'immediate' })}`;
    const word = 'Supercalifragilistic'.repeat(6); // 120 characters, no break
    const url = `https://example.com/${'a'.repeat(90)}/${'b'.repeat(40)}`;
    const put = (id: string, extra: Record<string, unknown>) => call('PUT', cardPath(id), { auth: hermes, body: card(id, extra) });
    await put('hermes:long:decision', { title: `Decide ${word}`, body: `Lead with ${url} and \`${word}\` in it.\n\n## Proposal\n\n${word}`, labels: ['a-very-long-label-of-32-chars-xx', 'another-long-label-32-characters'], source: { url: `https://${'sub'.repeat(12)}.example.com/x`, label: word } });
    await put('hermes:long:update', { kind: 'artifact', title: word, summary: `${url} ${word}` });
    await put('hermes:long:signal', { kind: 'signal', title: `Signal ${word}`, body: `| ${word} | ${word} |\n| --- | --- |\n| a | b |` });
    await call('POST', `/api/me/cards/${encodeURIComponent('hermes:long:update')}/ack`, { auth: `Session ${session.access_token}` });
    for (const width of [360, 390]) {
      await page.setViewport({ width, height: 844, isMobile: true, hasTouch: true });
      await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
      await page.waitForSelector('article[data-card="hermes:long:decision"]');
      const r = await page.evaluate(() => {
        const W = document.documentElement.clientWidth;
        // Boxes past the right edge, except inside something that scrolls or clips its own overflow (a table, a pre).
        const contained = (e: Element) => {
          for (let a = e.parentElement; a; a = a.parentElement) if (['auto', 'scroll', 'hidden', 'clip'].includes(getComputedStyle(a).overflowX) && a !== document.documentElement && a !== document.body) return true;
          return false;
        };
        const wide = [...document.querySelectorAll('body *')].filter((e) => e.getBoundingClientRect().right > W + 1 && !contained(e)).map((e) => `${e.tagName}.${String(e.className).slice(0, 40)}`);
        return { W, scrollW: document.documentElement.scrollWidth, wide: wide.slice(0, 5) };
      });
      expect(r.wide, String(width)).toEqual([]);
      expect(r.scrollW, String(width)).toBe(r.W);
    }
  });
});

describe('theme', () => {
  const scheme = (value: 'light' | 'dark') => page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value }]);
  /** Whether the page is dark, by its class and by what is painted. */
  const looks = () =>
    page.evaluate(() => ({ dark: document.documentElement.classList.contains('dark'), ground: getComputedStyle(document.body).backgroundColor }));
  const choose = async (choice: 'system' | 'light' | 'dark') => {
    await (await page.waitForSelector('[data-theme-menu]'))!.click();
    await (await page.waitForSelector(`[data-theme-choice="${choice}"]`))!.click();
  };

  it('follows a dark scheme before first paint when nothing is saved, and offers System, Light and Dark with System chosen', async () => {
    await scheme('light');
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    const light = await looks();
    await scheme('dark');
    // The first frame's class, from the inline script, before the app has run.
    await page.evaluateOnNewDocument(() => {
      document.addEventListener('DOMContentLoaded', () => ((window as unknown as { firstDark: boolean }).firstDark = document.documentElement.classList.contains('dark')), { once: true });
    });
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    expect(await page.evaluate(() => (window as unknown as { firstDark: boolean }).firstDark)).toBe(true);
    const dark = await looks();
    expect(dark.dark).toBe(true);
    expect(dark.ground).not.toBe(light.ground);
    expect(await page.$eval('[data-theme-menu]', (b) => b.getAttribute('aria-label'))).toBe('Theme: System');
    await (await page.$('[data-theme-menu]'))!.click();
    expect(await page.$$eval('[data-theme-choice]', (items) => items.map((i) => [i.textContent, i.getAttribute('aria-checked')]))).toEqual([['System', 'true'], ['Light', 'false'], ['Dark', 'false']]);
  });

  it('keeps a saved Light under a dark scheme, from the first paint and through a scheme change', async () => {
    await page.evaluate(() => localStorage.setItem('pbcp.theme', 'light'));
    await scheme('dark');
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    expect((await looks()).dark).toBe(false);
    await scheme('light');
    await scheme('dark');
    await new Promise((r) => setTimeout(r, 200));
    expect((await looks()).dark).toBe(false);
    expect(await page.$eval('[data-theme-menu]', (b) => b.getAttribute('aria-label'))).toBe('Theme: Light');
  });

  it('under System, follows the scheme as it changes without a reload; a pick stops that, System starts it again, and Settings agrees', async () => {
    await scheme('light');
    await page.goto(`${headUrl()}/settings/preferences`, { waitUntil: 'networkidle0' });
    expect((await looks()).dark).toBe(false);
    await scheme('dark');
    await page.waitForFunction(() => document.documentElement.classList.contains('dark'));
    await scheme('light');
    await page.waitForFunction(() => !document.documentElement.classList.contains('dark'));

    await choose('dark');
    await page.waitForFunction(() => document.documentElement.classList.contains('dark'));
    expect(await page.evaluate(() => localStorage.getItem('pbcp.theme'))).toBe('dark');
    expect(await page.$eval('select[aria-label="Theme"]', (s) => (s as HTMLSelectElement).value)).toBe('dark');
    await scheme('dark');
    await scheme('light');
    await new Promise((r) => setTimeout(r, 200));
    expect((await looks()).dark).toBe(true);

    await page.select('select[aria-label="Theme"]', 'system');
    await page.waitForFunction(() => !document.documentElement.classList.contains('dark'));
    expect(await page.evaluate(() => localStorage.getItem('pbcp.theme'))).toBeNull();
    expect(await page.$eval('[data-theme-menu]', (b) => b.getAttribute('aria-label'))).toBe('Theme: System');
    await scheme('dark');
    await page.waitForFunction(() => document.documentElement.classList.contains('dark'));
  });
});

describe('settings: notifications', () => {
  it('shows "Daily brief at <time>" and "Urgent cards" side by side, editable on this device only; on an iPhone in Safari, says to install first', async () => {
    const other = await ownerSession(OWNER, 'phone');
    await call('PATCH', `/api/me/settings/devices/${other.deviceId}`, { auth: other.auth, body: { daily_notification: { enabled: true, time: '06:45' }, urgent_notification: { enabled: true } } });
    await page.goto(`${headUrl()}/settings/devices`, { waitUntil: 'networkidle0' });
    const mine = `[data-notifications="${session.device_id}"]`;
    await page.waitForFunction((sel) => document.querySelector(`${sel} [data-notify-note]`)?.textContent?.includes('this device’s timezone'), {}, mine);
    const switches = (sel: string) => page.$$eval(`${sel} [data-notify-switch]`, (bs) => bs.map((b) => [b.getAttribute('data-notify-switch'), b.getAttribute('aria-checked'), (b as HTMLButtonElement).disabled]));
    expect(await switches(mine)).toEqual([['daily', 'false', false], ['urgent', 'false', false]]);
    // "Daily brief at <time>": the words around the time select, which shows 07:00 (below).
    expect(await page.$eval(`${mine} [data-daily-notification]`, (n) => {
      const c = n.cloneNode(true) as HTMLElement;
      c.querySelector('select')!.replaceWith(`<${(n.querySelector('select') as HTMLSelectElement).value}>`);
      return c.textContent!.replace(/\s+/g, ' ').trim();
    })).toMatch(/^Daily brief\s*at\s*<07:00>$/);
    expect(await page.$eval(`${mine} [data-urgent-notification]`, (n) => n.textContent)).toBe('Urgent cardsas they arrive');
    expect(await page.$eval(`${mine} [data-notify-time]`, (t) => [(t as HTMLSelectElement).value, t.querySelectorAll('option').length])).toEqual(['07:00', 96]);
    // Side by side, on a phone too.
    for (const width of [1280, 360]) {
      await page.setViewport({ width, height: 844 });
      const tops = await page.$$eval(`${mine} [data-notify-switch]`, (bs) => bs.map((b) => Math.round(b.getBoundingClientRect().top)));
      expect(tops[0], String(width)).toBe(tops[1]);
    }
    const theirs = `[data-notifications="${other.deviceId}"]`;
    expect(await switches(theirs)).toEqual([['daily', 'true', true], ['urgent', 'true', true]]);
    expect(await page.$eval(`${theirs} [data-notify-time]`, (t) => (t as HTMLSelectElement).value)).toBe('06:45');
    expect(await page.$eval(`${theirs} [data-notify-note]`, (n) => n.textContent)).toBe('Set on that device.');

    await page.setUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1');
    await page.reload({ waitUntil: 'networkidle0' });
    await page.waitForFunction((sel) => document.querySelector(`${sel} [data-notify-note]`)?.textContent?.includes('Home Screen'), {}, mine);
    expect(await switches(mine)).toEqual([['daily', 'false', true], ['urgent', 'false', true]]);
  });
});

describe('settings: renaming a producer', () => {
  it('edits the name in place: Enter saves and it survives a reload, Escape puts it back, blur saves; a nameless one shows its root', async () => {
    await page.goto(`${headUrl()}/settings/producers`, { waitUntil: 'networkidle0' });
    const name = '[data-token="goalpath"] [data-producer-name]';
    await page.waitForSelector(name);
    expect(await page.$eval(name, (b) => b.textContent)).toBe('goalpath'); // minted without a name
    await page.click(name);
    const input = '[data-token="goalpath"] [data-producer-name-input]';
    await page.waitForSelector(input);
    await page.$eval(input, (i) => (i as HTMLInputElement).select());
    await page.type(input, 'Milestones');
    await page.keyboard.press('Enter');
    await page.waitForFunction((sel) => document.querySelector(sel)?.textContent === 'Milestones', {}, name);
    expect(await page.$eval('[data-token="goalpath"] [data-root]', (p) => p.textContent)).toBe('Milestones · goalpath');

    await page.reload({ waitUntil: 'networkidle0' });
    await page.waitForSelector(name);
    expect(await page.$eval(name, (b) => b.textContent)).toBe('Milestones');

    await page.click(name);
    await page.waitForSelector(input);
    await page.type(input, ' and more');
    await page.keyboard.press('Escape');
    await page.waitForSelector(name);
    expect(await page.$eval(name, (b) => b.textContent)).toBe('Milestones');

    await page.click(name);
    await page.waitForSelector(input);
    await page.$eval(input, (i) => (i as HTMLInputElement).select());
    await page.type(input, 'GoalPath');
    await page.click('[data-section-settings="producers"] h3'); // leaving the field saves
    await page.waitForFunction((sel) => document.querySelector(sel)?.textContent === 'GoalPath', {}, name);
    await page.reload({ waitUntil: 'networkidle0' });
    await page.waitForSelector(name);
    expect(await page.$eval(name, (b) => b.textContent)).toBe('GoalPath');
  });
});

describe('settings at phone widths', () => {
  it('keeps every settings page on the screen, with nothing scrolling sideways, and a paired producer’s root on one line', async () => {
    const auth = `Session ${session.access_token}`;
    await mintProducerToken(testDb(), { headId: OWNER, root: 'hermes', instance: 'mac-mini-in-the-office', executor: true });
    const c = (await call('POST', '/api/me/settings/pairing', { auth })).body;
    await call('POST', '/api/pair', { body: { code: c.code, root: 'n8n', name: 'n8n on MacBook Pro of the kitchen table' }, headers: { 'x-real-ip': '203.0.113.77' } });
    for (const width of [360, 390]) {
      await page.setViewport({ width, height: 844, isMobile: true, hasTouch: true });
      for (const path of ['/settings', '/settings/producers', '/settings/devices', '/settings/preferences', '/settings/invites']) {
        await page.goto(`${headUrl()}${path}`, { waitUntil: 'networkidle0' });
        if (path === '/settings/producers') await page.waitForSelector('[data-token="n8n"] [data-paired]');
        const r = await page.evaluate(() => {
          const W = document.documentElement.clientWidth;
          // No exemption for boxes that scroll, except a code snippet: a settings row that needs sideways scrolling is the bug.
          const wide = [...document.querySelectorAll('main *')].filter((e) => e.getBoundingClientRect().right > W + 1).map((e) => `${e.tagName}.${String(e.className).slice(0, 40)}`);
          const scrollers = [...document.querySelectorAll('main *')].filter((e) => e.tagName !== 'PRE' && e.scrollWidth > e.clientWidth + 1 && ['auto', 'scroll'].includes(getComputedStyle(e).overflowX)).map((e) => e.tagName);
          const root = document.querySelector('[data-token="n8n"] [data-root]');
          const rootLines = root ? Math.round(root.getBoundingClientRect().height / parseFloat(getComputedStyle(root).lineHeight)) : null;
          return { W, scrollW: document.documentElement.scrollWidth, wide: wide.slice(0, 5), scrollers, rootLines };
        });
        const at = `${path} at ${width}`;
        expect(r.wide, at).toEqual([]);
        expect(r.scrollers, at).toEqual([]);
        expect(r.scrollW, at).toBe(r.W);
        if (path === '/settings/producers') expect(r.rootLines, at).toBe(1);
      }
    }
    await page.setViewport({ width: 1280, height: 844 });
  });
});

describe('iPhone Safari', () => {
  it('gets 16px text in every field on a touch screen, so focusing one never zooms the page; the masthead and day headers are opaque', async () => {
    await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('[data-day]');
    expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
    for (const path of ['/orders', '/settings/producers', '/settings/preferences']) {
      await page.goto(`${headUrl()}${path}`, { waitUntil: 'networkidle0' });
      await page.waitForSelector('textarea, input');
      const sizes = await page.$$eval('input, textarea, select', (fs) => fs.map((f) => parseFloat(getComputedStyle(f).fontSize)));
      expect(sizes.length, path).toBeGreaterThan(0);
      expect(sizes.filter((x) => x < 16), path).toEqual([]);
    }
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('[data-day]');
    const alpha = (sel: string) => page.$eval(sel, (e) => {
      const c = getComputedStyle(e).backgroundColor;
      const m = /rgba?\(([^)]+)\)|color\([^ ]+ [^ ]+ [^ ]+ [^ /]+(?: \/ ([\d.]+))?\)/.exec(c)!;
      const parts = m[1]?.split(',') ?? [];
      return parts.length === 4 ? Number(parts[3]) : m[2] !== undefined ? Number(m[2]) : 1;
    });
    expect(await alpha('[data-masthead]')).toBe(1);
    expect(await page.$eval('[data-day]', (h) => getComputedStyle(h).position)).toBe('sticky');
    expect(await alpha('[data-day]')).toBe(1);
  });
});

describe('a producer’s table on a phone', () => {
  it('keeps prices and headings whole and scrolls sideways in its own box, never widening the page', async () => {
    const n8n = `Bearer ${await mintProducerToken(testDb(), { headId: OWNER, root: 'n8n' })}`;
    const rows = [
      ['[SuperSix EVO 2 · Mike’s Bikes (Tungsten Blue) (sold out)](https://mikesbikes.example/a)', '$5,599.95', '$5,599.95', '$5,599.95', '—'],
      ['[SuperSix EVO 3 · Bike Attack (all sizes)](https://bikeattack.example/b)', '$6,999', '$6,999', '$6,999', '−$300'],
    ];
    const body = ['## Bikes (size 56)', '', '| Item | Today | Yesterday | 30-day low | Change |', '| --- | ---: | ---: | ---: | ---: |', ...rows.map((r) => `| ${r.join(' | ')} |`)].join('\n');
    await call('PUT', cardPath('n8n:prices:1'), { auth: n8n, body: card('n8n:prices:1', { kind: 'artifact', title: 'Prices · Tue 27 Oct', body }) });
    await until(async () => (await row('n8n:prices:1')).renderedHtml !== null);
    for (const width of [360, 390]) {
      await page.setViewport({ width, height: 844, isMobile: true, hasTouch: true });
      await page.goto(`${headUrl()}/card/${encodeURIComponent('n8n:prices:1')}`, { waitUntil: 'networkidle0' });
      await page.waitForSelector('.rendered table');
      const r = await page.evaluate(() => {
        const table = document.querySelector<HTMLElement>('.rendered table')!;
        // Lines of a cell's text: the distinct tops of its rendered line boxes.
        const line = (e: Element) => {
          const range = document.createRange();
          range.selectNodeContents(e);
          return new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size;
        };
        const cells = [...table.querySelectorAll('th, td')].filter((c) => !c.querySelector('a') && c.textContent!.trim() !== 'Item');
        return {
          pageFits: document.documentElement.scrollWidth === document.documentElement.clientWidth,
          tableInCard: table.getBoundingClientRect().right <= document.documentElement.clientWidth,
          scrolls: getComputedStyle(table).overflowX,
          multiLine: cells.filter((c) => line(c) > 1).map((c) => c.textContent),
          rightAligned: getComputedStyle(table.querySelector('td:nth-child(2)')!).textAlign,
        };
      });
      expect(r, String(width)).toEqual({ pageFits: true, tableInCard: true, scrolls: 'auto', multiLine: [], rightAligned: 'right' });
    }
  });

  it('scrolls the table sideways under a finger, on the card page and on the brief, without swiping the card', async () => {
    const n8n = `Bearer ${await mintProducerToken(testDb(), { headId: OWNER, root: 'n8n' })}`;
    const rows = [
      '| hello@goalpath.example | Stripe Webhook Event: payment_intent.payment_failed | Thu 29 Oct |',
      '| editor@premium.newsletter.example.se | Norrländska gjuterier byter fossilt kol mot svenskt ”Säkrar i krisläge” | Thu 29 Oct |',
      '| notifications@github.example | Re: [morkeleb/pbcp-head] Menus no longer hide the masthead on a scrolled page | Thu 29 Oct |',
    ];
    const body = ['Archived without asking: 4 threads.', '', '| Sender | Subject | Date |', '| --- | --- | --- |', ...rows].join('\n');
    await call('PUT', cardPath('n8n:mail:archived'), { auth: n8n, body: card('n8n:mail:archived', { kind: 'artifact', title: 'Archived mail', body }) });
    await until(async () => (await row('n8n:mail:archived')).renderedHtml !== null);
    await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
    /** A finger from the table's right side leftwards: what the table scrolled by. */
    const swipe = async (table: string) => {
      const el = (await page.$(table))!;
      await el.evaluate((t) => t.scrollIntoView({ block: 'center' }));
      const box = (await el.boundingBox())!;
      const [x, y] = [box.x + box.width - 20, box.y + box.height / 2];
      await page.touchscreen.touchStart(x, y);
      for (let i = 1; i <= 10; i++) await page.touchscreen.touchMove(x - 20 * i, y);
      await page.touchscreen.touchEnd();
      await new Promise((r) => setTimeout(r, 400));
      return el.evaluate((t) => t.scrollLeft);
    };
    for (const [path, table] of [
      [`/card/${encodeURIComponent('n8n:mail:archived')}`, '.rendered table'],
    ] as const) {
      await page.goto(`${headUrl()}${path}`, { waitUntil: 'networkidle0' });
      await page.waitForSelector(table);
      expect(await page.$eval(table, (t) => t.scrollWidth > t.clientWidth), path).toBe(true);
      expect(await swipe(table), path).toBeGreaterThan(50);
      expect(await page.$('.toast'), path).toBeNull(); // not taken for the card's swipe
    }
    // On the brief, too: a row's body is behind its card page, but a decision's proposal and options render in place.
    const hermes = `Bearer ${await mintProducerToken(testDb(), { headId: OWNER, root: 'hermes' })}`;
    await call('PUT', cardPath('hermes:mail:sort'), { auth: hermes, body: card('hermes:mail:sort', { title: 'Archive these?', body: `Four newsletters.\n\n## Proposal\n\n${['| Sender | Subject | Date |', '| --- | --- | --- |', ...rows].join('\n')}` }) });
    await until(async () => (await row('hermes:mail:sort')).renderedHtml !== null);
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    const proposal = 'article[data-card="hermes:mail:sort"] .proposal table';
    await page.waitForSelector(proposal);
    expect(await swipe(proposal)).toBeGreaterThan(50);
    expect(await page.$('.toast')).toBeNull();
    expect((await row('hermes:mail:sort')).state).toBe('open');
  });
});

describe('the front door in a browser', () => {
  /** A visitor with no session on this device: a context of its own (the suite's page is signed in). */
  async function visitor(js = true) {
    const context = await browser.createBrowserContext();
    const p = await context.newPage();
    p.once('close', () => void context.close().catch(() => undefined));
    await p.setJavaScriptEnabled(js);
    await p.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
    return p;
  }
  const REPLY = 'hermes:demo:gmail-19c3a8e05f72:reply';

  it('renders the page and its demo brief without JavaScript', async () => {
    const p = await visitor(false);
    await p.goto(`${headUrl()}/`, { waitUntil: 'networkidle0' });
    const text = await p.evaluate(() => document.body.innerText);
    expect(text).toContain('Your day, unified.');
    expect(text).toContain('Reply to Anna re invoice timing');
    expect(text).toContain('Today’s brief');
    expect(await p.$('form[action="/api/invite"] input[name="email"]')).not.toBeNull();
    await p.close();
  });

  it('lets a visitor decide a demo card: it settles in place, and nothing is sent', async () => {
    const p = await visitor();
    const sent: string[] = [];
    p.on('request', (r) => void (r.url().includes('/api/me/') && !r.url().includes('/api/me/svg/') && sent.push(`${r.method()} ${new URL(r.url()).pathname}`)));
    const errors: string[] = [];
    p.on('pageerror', (e) => errors.push(String(e)));
    await p.goto(`${headUrl()}/`, { waitUntil: 'networkidle0' });
    const card = `[data-hero-layout="timeline"] article[data-card="${REPLY}"]`;
    await p.waitForSelector(card);
    await (await p.$(`xpath/.//div[@data-hero-layout="timeline"]//article[@data-card="${REPLY}"]//button[normalize-space(.)="approve"]`))!.click();
    await p.waitForFunction((sel) => document.querySelector(sel)?.textContent?.includes('Approved'), {}, card);
    expect(sent).toEqual([]);
    expect(errors).toEqual([]);
    await p.close();
  });

  it('sends a visitor who is signed in on this device on to the brief', async () => {
    const p = await visitor();
    await p.goto(`${headUrl()}/signin`);
    await p.evaluate((t) => localStorage.setItem('pbcp.session', JSON.stringify(t)), session);
    await p.goto(`${headUrl()}/`);
    await p.waitForFunction(() => location.pathname === '/brief');
    await p.close();
  });
});

describe('menus on a scrolled page', () => {
  it('keeps the masthead in view while the menu, or a card’s ⋮ menu, is open', async () => {
    await page.setViewport({ width: 390, height: 400, isMobile: true, hasTouch: true }); // short, so the brief scrolls
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('article[data-kind="decision"]');
    await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
    await page.waitForFunction(() => scrollY > 100);
    const mast = () => page.$eval('[data-masthead]', (m) => Math.round(m.getBoundingClientRect().top));
    expect(await mast()).toBe(0);
    for (const trigger of ['[data-masthead] button[aria-label="Pages"]', 'article[data-kind="decision"] button[aria-label="Card actions"], article[data-kind="decision"] [aria-haspopup="menu"]']) {
      await (await page.$(trigger))!.tap();
      await page.waitForSelector('[role="menu"]');
      expect(await mast(), trigger).toBe(0);
      expect(await page.evaluate(() => getComputedStyle(document.body).overflow), trigger).not.toBe('hidden');
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => !document.querySelector('[role="menu"]'));
    }
  });
});

describe('one masthead', () => {
  /** The masthead's shared parts, with the ids Radix generates per render taken out, and its height. */
  const shared = () =>
    page.evaluate(() => {
      const parts = [...document.querySelectorAll('[data-masthead-shared]')].map((e) => {
        const c = e.cloneNode(true) as Element;
        c.querySelector('[data-masthead-page-tools]')?.replaceChildren(); // the page's own tool (the brief's label filter)
        for (const el of [c, ...c.querySelectorAll('*')]) for (const a of ['id', 'aria-controls', 'aria-labelledby', 'aria-describedby']) el.removeAttribute(a);
        return c.outerHTML;
      });
      return { parts, height: document.querySelector('[data-masthead]')!.getBoundingClientRect().height, row: document.querySelector('[data-masthead-row]')!.getBoundingClientRect() };
    });

  for (const width of [390, 1280]) {
    it(`is the same on the brief, a card and orders at ${width} px: name, dateline, tools; only the row under the name differs`, async () => {
      await page.setViewport({ width, height: 844 });
      const seen: Array<Awaited<ReturnType<typeof shared>>> = [];
      for (const path of ['/brief', `/card/${encodeURIComponent('goalpath:item:1:ship')}`, '/orders']) {
        await page.goto(`${headUrl()}${path}`, { waitUntil: 'networkidle0' });
        await page.waitForFunction(() => document.querySelector('[data-dateline]')?.textContent);
        seen.push(await shared());
      }
      expect(seen[0]!.parts).toHaveLength(3); // the name, the dateline, the tools
      expect(seen[0]!.parts.join('')).toContain('>Brief</h1>');
      for (const s of seen.slice(1)) {
        expect(s.parts).toEqual(seen[0]!.parts);
        expect(s.height).toBeCloseTo(seen[0]!.height, 0);
        expect(s.row).toEqual(seen[0]!.row); // the row is where it is, the same size, on every route
      }
      // The brief's row is its week strip; the others' is the way back and the page's title.
      await page.goto(`${headUrl()}/orders`, { waitUntil: 'networkidle0' });
      expect(await page.$eval('[data-masthead-row]', (r) => r.textContent)).toBe('← BriefOrders');
      expect(await page.$('[data-masthead-row] nav[aria-label="Week"]')).toBeNull();
      expect(await page.$$eval('[data-masthead]', (ms) => ms.length)).toBe(1);
    });
  }

  it('dates the masthead with the time of day in words, on the device’s clock and timezone', async () => {
    await page.emulateTimezone('America/New_York');
    for (const [local, word] of [['2026-10-27T08:15:00-04:00', 'morning'], ['2026-10-27T13:00:00-04:00', 'afternoon'], ['2026-10-27T19:45:00-04:00', 'evening']] as const) {
      const context = page.browserContext();
      const p = await context.newPage();
      await p.emulateTimezone('America/New_York');
      // The device's clock, fixed: new Date() and Date.now() say `local`.
      await p.evaluateOnNewDocument((ms: number) => {
        const Real = Date;
        class Fixed extends Real {
          constructor(...a: unknown[]) {
            super(...((a.length ? a : [ms]) as [number]));
          }
          static override now() {
            return ms;
          }
        }
        globalThis.Date = Fixed as DateConstructor;
      }, Date.parse(local));
      await p.goto(`${headUrl()}/orders`, { waitUntil: 'networkidle0' });
      await p.waitForFunction(() => document.querySelector('[data-dateline]')?.textContent);
      expect(await p.$eval('[data-dateline]', (d) => d.textContent)).toBe(`Tue 27 Oct · ${word}`);
      await p.close();
    }
  });
});

describe('the card page', () => {
  it('opens from a link in the brief without a reload: the card, not "No such card."', async () => {
    await page.setViewport({ width: 1280, height: 900 });
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    const before = await page.evaluate(() => ((window as unknown as { marker: number }).marker = 1));
    const link = await page.waitForSelector('xpath/.//article[contains(@class,"update-row")]//a[normalize-space(.)="Burndown"]', { timeout: 5000 });
    await link!.click();
    await page.waitForFunction(() => location.pathname === `/card/${encodeURIComponent('goalpath:report:1')}`, { timeout: 5000 });
    await page.waitForFunction(() => document.querySelector('main')?.textContent?.includes('Burndown') || document.body.textContent?.includes('No such card.'));
    expect(await page.evaluate(() => document.body.textContent?.includes('No such card.'))).toBe(false);
    expect(await page.evaluate(() => (window as unknown as { marker?: number }).marker)).toBe(before); // a client navigation, not a reload
    expect(errors).toEqual([]);
  });


  it('shows the card as the brief does, body open, then its decision log as a table', async () => {
    const id = 'goalpath:item:1:ship';
    await call('POST', `/api/me/cards/${encodeURIComponent(id)}/decision`, { auth: `Session ${session.access_token}`, body: { decision: 'ship-next', comment: 'After the review.' } });
    await page.goto(`${headUrl()}/card/${encodeURIComponent(id)}`, { waitUntil: 'networkidle0' });
    const article = (await page.waitForSelector(`[data-card-page] article[data-card="${id}"][data-kind="decision"]`))!;
    expect(await article.$('.more-trigger')).toBeNull(); // no "More": the body is open
    expect(await page.$eval('[data-masthead-row]', (r) => r.textContent)).toBe('← BriefDecision');
    const rows = await page.$$eval('[data-decision-log] tbody tr', (rs) => rs.map((r) => [...r.querySelectorAll('td')].map((td) => td.textContent)));
    expect(rows).toHaveLength(1);
    expect(rows[0]![1]).toBe('ship-next“After the review.”');
    expect(rows[0]![2]).toBe('browser'); // the device that recorded it, by name
  });
});

describe('settings', () => {
  /** Nothing of /connect's reference on a settings page: no facts table, no curl, no pairing steps, no assistant steps. */
  const noReference = async (path: string) => {
    for (const sel of ['[data-connect-facts]', '[data-snippet="curl"]', '[data-pairing-steps]', '[data-steps]', '[data-section-settings="this-head"]', '[data-section-settings="connect"]']) {
      expect(await page.$(sel), `${path} ${sel}`).toBeNull();
    }
  };

  it('is an index of four pages, each a link with one line, under the shared masthead, with a line to /connect', async () => {
    await page.goto(`${headUrl()}/settings`, { waitUntil: 'networkidle0' });
    expect(await page.$eval('[data-masthead-row]', (r) => r.textContent)).toBe('← BriefSettings');
    const links = await page.$$eval('[data-settings-link]', (as) => as.map((a) => [a.getAttribute('href'), (a as HTMLElement).innerText.split('\n').filter((l) => l !== '→')]));
    expect(links).toEqual([
      ['/settings/producers', ['Producers', 'Tokens, pairing codes, ceilings and sensitivity.']],
      ['/settings/devices', ['Devices', 'Where you’re signed in, notifications, and assistants.']],
      ['/settings/preferences', ['Preferences', 'Theme, timezone and sensitivity.']],
      ['/settings/invites', ['Invite requests', 'Who asked for an invite at the front door.']],
    ]);
    expect(await page.$eval('[data-connect-link] a', (a) => a.getAttribute('href'))).toBe('/connect#head');
    await noReference('/settings');
    // The masthead menu's Settings opens the index.
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    await (await page.$('[data-masthead] button[aria-label="Pages"]'))!.click();
    await (await page.waitForSelector('xpath/.//a[@href="/settings" and normalize-space(.)="Settings"]'))!.click();
    await page.waitForFunction(() => location.pathname === '/settings');
  });

  it('gives each page its own controls under "← Settings", and nothing from /connect', async () => {
    const pages: Array<[string, string, string[]]> = [
      ['/settings/producers', 'Producers', ['[data-producer-tokens], [data-new-producer]', '[data-new-producer] input', '[data-pairing] button', '[data-label-ceilings-title]']],
      ['/settings/devices', 'Devices', ['[data-devices]', '[data-this-device]', '[data-notifications]', 'xpath/.//button[.="Enrol another device"]', '[data-connect-assistant] [data-value="mcp"]']],
      ['/settings/preferences', 'Preferences', ['select[aria-label="Theme"]', 'input[aria-label="Timezone override"]']],
      ['/settings/invites', 'Invite requests', ['[data-section-settings="invites"]']],
    ];
    for (const [path, title, controls] of pages) {
      await page.goto(`${headUrl()}${path}`, { waitUntil: 'networkidle0' });
      expect(await page.$eval('[data-masthead-row]', (r) => r.textContent), path).toBe(`← Settings${title}`);
      expect(await page.$eval('[data-masthead-row] a', (a) => a.getAttribute('href'))).toBe('/settings');
      for (const c of controls) expect(await page.waitForSelector(c, { timeout: 5000 }).catch(() => null), `${path} ${c}`).not.toBeNull();
      await noReference(path);
    }
    await page.goto(`${headUrl()}/settings/devices`, { waitUntil: 'networkidle0' });
    expect(await page.$eval('[data-connect-assistant] [data-value="mcp"]', (c) => c.textContent)).toBe(`${headUrl()}/api/mcp`);
    expect(await page.$eval('[data-connect-assistant] [data-connect-link] a', (a) => a.getAttribute('href'))).toBe('/connect#assistant');
    expect(await page.$eval('[data-this-device]', (d) => d.closest('[data-device]')!.textContent)).toContain('browser');
    expect(errors).toEqual([]);
  });

  it('mints a token shown once, with the three values filled as /connect gives them, and a line to /connect for the rest', async () => {
    await page.goto(`${headUrl()}/connect`, { waitUntil: 'networkidle0' });
    const pub = await page.$$eval('[data-producer-config] [data-value]', (cs) => Object.fromEntries(cs.map((c) => [c.getAttribute('data-value'), c.textContent])));
    expect(pub.PBCP_TOKEN).toBe('<token>');
    await page.goto(`${headUrl()}/settings/producers`, { waitUntil: 'networkidle0' });
    await page.type('input[aria-label="New producer’s root"]', 'hermes');
    await (await page.$('xpath/.//button[.="New producer"]'))!.click();
    await page.waitForSelector('[data-minted] [data-producer-config]');
    const token = (await page.$eval('[data-minted] [data-snippet="token"]', (t) => t.textContent))!;
    expect(token).toMatch(/^pbcp_/);
    expect(await page.$eval('[data-minted]', (m) => m.textContent)).toContain('This is the only time it is shown');
    const filled = await page.$$eval('[data-minted] [data-producer-config] [data-value]', (cs) => Object.fromEntries(cs.map((c) => [c.getAttribute('data-value'), c.textContent])));
    expect(filled).toEqual({ ...pub, PBCP_TOKEN: token });
    expect(await page.$eval('[data-minted] [data-connect-link] a', (a) => a.getAttribute('href'))).toBe('/connect#producer');
    await page.waitForFunction(() => document.querySelector('[data-producer-tokens]')?.textContent?.includes('hermes'));

    await page.reload({ waitUntil: 'networkidle0' });
    expect(await page.$('[data-minted]')).toBeNull();
    expect(await page.content()).not.toContain(token); // never shown again
    expect(errors).toEqual([]);
  });
});

describe('OAuth consent', () => {
  it('asks a signed-out owner to sign in first, then names the app and what it may do, and Allow sends the code back', async () => {
    const reg = await (await fetch(`${headUrl()}/api/oauth/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'Claude', redirect_uris: ['https://claude.example/api/mcp/auth_callback'] }) })).json();
    const auth = new URL(`${headUrl()}/api/oauth/authorize`);
    const params = { response_type: 'code', client_id: reg.client_id, redirect_uri: 'https://claude.example/api/mcp/auth_callback', code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM', code_challenge_method: 'S256', state: 'xyz', scope: 'owner' };
    for (const [k, v] of Object.entries(params)) auth.searchParams.set(k, v);

    // Signed out: to sign-in, which would bring the owner back.
    const out = await (await browser.createBrowserContext()).newPage();
    await out.goto(auth.href, { waitUntil: 'networkidle0' });
    expect(new URL(out.url()).pathname).toBe('/signin');
    expect(new URL(out.url()).searchParams.get('next')).toMatch(/^\/oauth\/consent\?request=/);
    await out.browserContext().close();

    // Signed in (the page's session): the app's name, the sentence, where it returns.
    await page.goto(auth.href, { waitUntil: 'networkidle0' });
    await page.waitForSelector('[data-consent]');
    expect(await page.$eval('[data-client-name]', (e) => e.textContent)).toBe('Claude');
    expect(await page.$eval('[data-consent]', (e) => e.textContent)).toContain('Allow this app to read your brief and record your decisions.');
    expect(await page.$eval('[data-consent]', (e) => e.textContent)).toContain('claude.example');
    await page.setRequestInterception(true);
    let back = '';
    const intercept = (r: HTTPRequest) => {
      if (!r.url().startsWith('https://claude.example/')) return void r.continue();
      if (r.url().startsWith('https://claude.example/api/mcp/auth_callback')) back = r.url();
      void r.respond({ status: 200, body: 'ok' });
    };
    page.on('request', intercept);
    await (await page.$('[data-allow]'))!.click();
    await until(async () => back !== '');
    const u = new URL(back);
    expect(u.searchParams.get('state')).toBe('xyz');
    expect(u.searchParams.get('code')).toMatch(/^[A-Za-z0-9_-]{40,}$/);
    page.off('request', intercept);
    await page.setRequestInterception(false);

    // A request whose payload was altered (a name and a return address of the attacker's choosing): nothing from it is
    // shown, because the page shows only what the head verified.
    const signed = new URL((await fetch(auth, { redirect: 'manual' })).headers.get('location')!).searchParams.get('request')!;
    const [h, body, sig] = signed.split('.');
    const claims = JSON.parse(Buffer.from(body!, 'base64url').toString());
    const forged = { ...claims, req: { ...claims.req, client_name: 'Totally Your Bank', redirect_uri: 'https://attacker.example/cb' } };
    await page.goto(`${headUrl()}/oauth/consent?request=${[h, Buffer.from(JSON.stringify(forged)).toString('base64url'), sig].join('.')}`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('[role="alert"]');
    expect(await page.$('[data-consent]')).toBeNull();
    const text = await page.$eval('body', (b) => b.textContent ?? '');
    expect(text).toContain('This request cannot be used.');
    expect(text).not.toMatch(/Totally Your Bank|attacker\.example/);
  });
});

describe('a superseded card (RFC 0.8 §7.3, §8)', () => {
  const chain = ['mail:gmail:a579b8f51eb988eeb7b57db2:triage', 'mail:gmail:445cc4469bdb46ff0910f9bf:triage', 'mail:gmail:d64acb204b83aca9ff63b659:triage-2', 'mail:gmail:7314bfd0299acbc34c435885:triage-3'];
  const triage = (i: number) => card(chain[i]!, { producer: 'mail', thread: 'thr-1a19faefeef3ed82', title: `Triage ${i + 1}`, actions: ['archive', 'keep', 'task'], ...(i > 0 ? { supersedes: chain[i - 1] } : {}) });
  const mail = () => mintProducerToken(testDb(), { headId: OWNER, root: 'mail' }).then((t) => `Bearer ${t}`);

  it('offers no controls anywhere, and links to the newest card of its chain; earlier days do not list it', async () => {
    const auth = await mail();
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().replace(/\.\d+Z$/, 'Z');
    await call('POST', '/api/test', { body: { clock: yesterday } });
    await call('PUT', cardPath(chain[0]!), { auth, body: triage(0) }); // received yesterday
    await call('POST', '/api/test', { body: { clock: null } });
    for (const i of [1, 2, 3]) await call('PUT', cardPath(chain[i]!), { auth, body: triage(i) });
    await call('POST', `/api/me/cards/${encodeURIComponent(chain[3]!)}/decision`, { auth: `Session ${session.access_token}`, body: { decision: 'task' } });
    // The card page of the first: no actions, no Dismiss, no Edit; the way to the current card.
    await page.goto(`${headUrl()}/card/${encodeURIComponent(chain[0]!)}`, { waitUntil: 'networkidle0' });
    const first = `article[data-card="${chain[0]}"]`;
    await page.waitForSelector(`${first} [data-replaced-by]`);
    expect(await page.$$(`${first} .decide-row, ${first} [data-options], ${first} button[data-action]`)).toEqual([]);
    expect(await page.$eval(`${first} [data-replaced-by] a`, (a) => [a.getAttribute('href'), a.textContent])).toEqual([`/card/${encodeURIComponent(chain[3]!)}`, 'Replaced by a newer card → Triage 4']);
    // The brief: none of the superseded cards, on any day; only the decided current one is anywhere.
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('[data-brief-day], section[data-section]');
    for (const id of chain.slice(0, 3)) expect(await page.$(`article[data-card="${id}"]`), id).toBeNull();
    expect(errors).toEqual([]);
  });

  it('an update replaced on an earlier day offers no Acknowledge: it says Replaced and links to its successor', async () => {
    const auth = await mail();
    const id = 'mail:gmail:5b0c1d2e3f4a5b6c7d8e9f00:summary';
    const next = 'mail:gmail:5b0c1d2e3f4a5b6c7d8e9f00:summary-2';
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().replace(/\.\d+Z$/, 'Z');
    await call('POST', '/api/test', { body: { clock: yesterday } });
    await call('PUT', cardPath(id), { auth, body: card(id, { producer: 'mail', kind: 'artifact', title: 'Summary 1' }) });
    await call('POST', '/api/test', { body: { clock: null } });
    await call('PUT', cardPath(next), { auth, body: card(next, { producer: 'mail', kind: 'artifact', title: 'Summary 2', supersedes: id }) });
    expect((await row(id)).state).toBe('superseded');
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    await press(await page.waitForSelector('[data-day-nav] button[aria-label="Previous day"]'));
    const old = `article[data-card="${id}"]`;
    await page.waitForSelector(`${old} [data-replaced-by]`);
    expect(await page.$$eval(`${old} button`, (bs) => bs.map((b) => b.textContent))).not.toContain('Acknowledge');
    expect(await page.$eval(`${old} [data-replaced-by] a`, (a) => [a.getAttribute('href'), a.textContent])).toEqual([`/card/${encodeURIComponent(next)}`, 'Replaced →']);
    expect(await page.$(`${old} [data-wants]`)).toBeNull();
    // Its own card page says the same.
    await page.goto(`${headUrl()}/card/${encodeURIComponent(id)}`, { waitUntil: 'networkidle0' });
    await page.waitForSelector(`${old} [data-replaced-by]`);
    expect(await page.$$eval(`${old} button`, (bs) => bs.map((b) => b.textContent))).not.toContain('Acknowledge');
    expect(errors).toEqual([]);
  });

  it('says so when the card was replaced after the page loaded, and offers the newer card, instead of reverting quietly', async () => {
    const auth = await mail();
    await call('PUT', cardPath(chain[0]!), { auth, body: triage(0) });
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    const first = `article[data-card="${chain[0]}"]`;
    await page.waitForSelector(`${first} button[data-action="archive"]`);
    // The producer replaces it while the page is open.
    await call('PUT', cardPath(chain[1]!), { auth, body: triage(1) });
    await (await page.$(`${first} button[data-action="archive"]`))!.click();
    await page.waitForSelector(`${first} [data-decide-notice]`);
    expect(await page.$eval(`${first} [data-decide-notice]`, (n) => n.textContent)).toBe('This card was replaced by “Triage 2”. Open it');
    expect(await page.$eval(`${first} [data-decide-notice] a`, (a) => a.getAttribute('href'))).toBe(`/card/${encodeURIComponent(chain[1]!)}`);
    expect(await page.$$(`${first} button[data-action]`)).toEqual([]); // no controls left to press again
    expect(await page.$(`${first} [data-replaced-by]`)).toBeNull(); // the notice says it, once
    expect((await row(chain[0]!)).state).toBe('superseded');
    expect(await testDb().select().from(decisionLog)).toEqual([]);
  });
});

describe('web orders', () => {
  const giveOrder = async (title: string) => {
    const r = await call('POST', '/api/me/orders', { auth: `Session ${session.access_token}`, body: { to_producer: '*', title, body: 'Any weekday morning.' } });
    return r.body as { id: string };
  };
  const note = (auth: string, order: string, n: number, title: string) => {
    const id = `hermes:order:${order.split(':')[2]}:progress-1-${n}`;
    return call('PUT', cardPath(id), { auth, body: card(id, { kind: 'signal', urgency: 'log', thread: order, references: [order], title, body: title }) });
  };
  const lease = (id: string) => page.$eval(`article[data-card="${id}"] [data-lease-line]`, (l) => l.textContent);

  it('says where the lease stands: waiting, claimed (since, until, renewals), lapsed', async () => {
    const hermes = `Bearer ${await mintProducerToken(testDb(), { headId: OWNER, root: 'hermes', executor: true })}`;
    const o = await giveOrder('Book the dentist');
    await page.goto(`${headUrl()}/orders`, { waitUntil: 'networkidle0' });
    expect(await lease(o.id)).toBe('waiting for an executor');
    await call('POST', `${cardPath(o.id)}/claim`, { auth: hermes, body: { lease_seconds: 600 } });
    await page.reload({ waitUntil: 'networkidle0' });
    expect(await lease(o.id)).toMatch(/^claimed by hermes at \d\d:\d\d, lease until \d\d:\d\d$/);
    await call('POST', `${cardPath(o.id)}/claim`, { auth: hermes, body: { lease_seconds: 600 } });
    await call('POST', `${cardPath(o.id)}/claim`, { auth: hermes, body: { lease_seconds: 600 } });
    await page.reload({ waitUntil: 'networkidle0' });
    expect(await lease(o.id)).toMatch(/^claimed by hermes at \d\d:\d\d, lease until \d\d:\d\d, renewed 2 times$/);
    // The head's clock runs past the lease, with no outcome.
    const expires = (await row(o.id)).claimExpiresAt!;
    await call('POST', '/api/test', { body: { clock: new Date(expires.getTime() + 60_000).toISOString().replace(/\.\d+Z$/, 'Z') } });
    await page.reload({ waitUntil: 'networkidle0' });
    const at = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'UTC' }).format(expires);
    expect(await lease(o.id)).toBe(`lease lapsed at ${at}`);
    expect(await page.$eval(`article[data-card="${o.id}"] [data-exec-state]`, (e) => e.textContent)).toBe('open');
  });

  it('lists the progress newest first, the latest shown and the rest behind "N earlier", the outcome above them', async () => {
    const hermes = `Bearer ${await mintProducerToken(testDb(), { headId: OWNER, root: 'hermes', executor: true })}`;
    const o = await giveOrder('Book the dentist');
    await call('POST', `${cardPath(o.id)}/claim`, { auth: hermes, body: { lease_seconds: 600 } });
    for (const [n, title] of [[1, 'Found two free slots'], [2, 'Picked Tuesday 09:00'], [3, 'Booking with the clinic']] as const) await note(hermes, o.id, n, title);
    await page.setViewport({ width: 360, height: 800 });
    await page.goto(`${headUrl()}/orders`, { waitUntil: 'networkidle0' });
    const block = `[data-order-progress="${o.id}"]`;
    const visible = () => page.$$eval(`${block} [data-progress-note]`, (ls) => ls.filter((l) => (l as HTMLElement).offsetParent !== null).map((l) => l.querySelector('a')!.textContent));
    expect(await visible()).toEqual(['Booking with the clinic']);
    await (await page.$(`xpath/.//*[@data-order-progress="${o.id}"]//button[contains(., "2 earlier")]`))!.click();
    await page.waitForFunction((b) => document.querySelectorAll(`${b} [data-progress-note]`).length === 3, {}, block);
    expect(await visible()).toEqual(['Booking with the clinic', 'Picked Tuesday 09:00', 'Found two free slots']);
    expect(await page.$eval(`${block} [data-progress-note]`, (l) => Math.round(l.getBoundingClientRect().height))).toBeLessThan(30); // one line
    // The outcome, when it comes, above the notes.
    const id = `hermes:order:${o.id.split(':')[2]}:outcome-1`;
    await call('PUT', cardPath(id), { auth: hermes, body: card(id, { kind: 'signal', title: 'Booked the dentist for Tuesday 09:00', thread: o.id, references: [o.id], 'orders.claim_seq': 1, 'orders.result': 'done' }) });
    await page.reload({ waitUntil: 'networkidle0' });
    const order = await page.$eval(`${block}`, (b) => [...b.querySelectorAll('article.update-row, [data-progress-note]')].map((e) => e.getAttribute('data-card') ?? e.getAttribute('data-progress-note')));
    expect(order[0]).toBe(id);
    expect(order.slice(1)).toHaveLength(1); // the latest note; the rest behind "2 earlier"
    expect(errors).toEqual([]);
  });

  it('puts an order with news since the last visit in the brief’s Updates, linking to the orders page; a quiet order is not there', async () => {
    const hermes = `Bearer ${await mintProducerToken(testDb(), { headId: OWNER, root: 'hermes', executor: true })}`;
    const busy = await giveOrder('Book the dentist');
    const quiet = await giveOrder('Renew the parking permit');
    for (const o of [busy, quiet]) await call('POST', `${cardPath(o.id)}/claim`, { auth: hermes, body: { lease_seconds: 600 } });
    await note(hermes, quiet.id, 1, 'Opened the council site');
    const seq = (await call('GET', '/api/me/seq', { auth: `Session ${session.access_token}` })).body.seq;
    await call('POST', '/api/me/visit', { auth: `Session ${session.access_token}`, body: { seq } });
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    expect(await page.$('[data-order-update]')).toBeNull();
    await note(hermes, busy.id, 1, 'Found two free slots');
    await page.reload({ waitUntil: 'networkidle0' });
    const rows = await page.$$eval('[data-order-update]', (rs) => rs.map((r) => [r.getAttribute('data-order-update'), r.querySelector('a')!.getAttribute('href'), r.querySelector('a')!.textContent]));
    expect(rows).toEqual([[busy.id, '/orders', 'Book the dentist — Found two free slots']]);
  });

  it('shows an order claimed and its progress without a reload', async () => {
    const hermes = `Bearer ${await mintProducerToken(testDb(), { headId: OWNER, root: 'hermes', executor: true })}`;
    await page.goto(`${headUrl()}/orders`, { waitUntil: 'networkidle0' });
    await page.type('textarea[aria-label="Order"]', 'Book the dentist\nAny weekday morning.');
    await (await page.$('xpath/.//button[.="Give order"]'))!.click();
    await page.waitForSelector('xpath/.//article//a[.="Book the dentist"]');
    const state = () => page.$$eval('[data-order-table] tr', (rs) => Object.fromEntries(rs.map((r) => [r.querySelector('th')!.textContent, r.querySelector('td')!.textContent])));
    expect((await state()).State).toBe('open');
    // The executor picks it up and reports a step; the page is left alone.
    const [order] = await testDb().select().from(cards).where(and(eq(cards.headId, OWNER), eq(cards.toProducer, '*')));
    await call('POST', `${cardPath(order!.id)}/claim`, { auth: hermes, body: { lease_seconds: 600 } });
    const k = order!.id.split(':')[2]!;
    await call('PUT', cardPath(`hermes:order:${k}:progress-1-1`), { auth: hermes, body: card(`hermes:order:${k}:progress-1-1`, { kind: 'signal', urgency: 'log', thread: order!.id, title: 'Found two free slots' }) });
    await page.waitForFunction(() => [...document.querySelectorAll('[data-order-table] tr')].some((r) => r.textContent === 'Stateclaimed'), { timeout: 15_000 });
    expect(await state()).toMatchObject({ State: 'claimed' });
    expect(await page.$eval('[data-lease-line]', (l) => l.textContent)).toMatch(/^claimed by hermes at /);
    await page.waitForSelector('xpath/.//*[contains(., "Found two free slots")]', { timeout: 5_000 });
    expect(errors).toEqual([]);
  }, 40_000);

  it('gives an order from the text field, shows its progress on the card, and cancels it after the undo window', async () => {
    const hermes = `Bearer ${await mintProducerToken(testDb(), { headId: OWNER, root: 'hermes', executor: true })}`;
    await page.goto(`${headUrl()}/orders`, { waitUntil: 'networkidle0' });
    await page.type('textarea[aria-label="Order"]', 'Renew the parking permit\nZone 4, before Friday.');
    await (await page.$('xpath/.//button[.="Give order"]'))!.click();
    await page.waitForSelector('xpath/.//article//a[.="Renew the parking permit"]');

    const [raw] = await testDb().select().from(cards).where(and(eq(cards.headId, OWNER), eq(cards.toProducer, '*')));
    const order = await row(raw!.id); // opened (at rest: the title and body are sealed)
    expect(order!.producerDoc).toMatchObject({ title: 'Renew the parking permit', body: 'Zone 4, before Friday.' });
    expect(order!.wildcardEligible).toEqual(['hermes']);
    await call('POST', `${cardPath(order!.id)}/claim`, { auth: hermes, body: { lease_seconds: 600 } });
    const k = order!.id.split(':')[2]!;
    for (const n of [1, 2, 3, 4]) {
      await call('PUT', cardPath(`hermes:order:${k}:progress-1-${n}`), { auth: hermes, body: card(`hermes:order:${k}:progress-1-${n}`, { kind: 'signal', urgency: 'log', thread: order!.id, title: `Step ${n}` }) });
    }

    await page.goto(`${headUrl()}/card/${encodeURIComponent(order!.id)}`, { waitUntil: 'networkidle0' });
    const text = await page.$eval('main', (m) => m.textContent);
    expect(await page.$$eval('[data-order-table] tr', (rs) => rs.map((r) => [r.querySelector('th')!.textContent, r.querySelector('td')!.textContent]))).toEqual(
      expect.arrayContaining([['State', 'claimed']]),
    );
    expect(await page.$eval('[data-lease-line]', (l) => l.textContent)).toMatch(/^claimed by hermes at \d\d:\d\d, lease until /);
    expect(text).toContain('Order and progress');
    expect(text).toContain('1 earlier updates'); // four updates: one folded, the latest three shown
    await (await page.$('xpath/.//button[.="Cancel order"]'))!.click();
    await page.waitForSelector('.toast');
    await until(async () => (await row(order!.id)).execState === 'cancelled');
    expect((await row(order!.id)).state).toBe('decided');
    expect(errors).toEqual([]);
  });
});

describe('tasks (RFC 0.9 §4.5 "Presenting a task")', () => {
  const ids = { bins: 'todoist:task:bins', pass: 'todoist:task:pass', dentist: 'todoist:task:dentist' };
  const today = () => new Date().toISOString().slice(0, 10);
  const yesterday = () => new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  let todoist: string;
  const put = (id: string, extra: Record<string, unknown>) => call('PUT', cardPath(id), { auth: todoist, body: card(id, { kind: 'task', ...extra }) });
  const taskRow = (id: string) => `article[data-kind="task"][data-card="${id}"]`;
  /** The screen as the person sees it, scrolled so the Tasks section starts under the masthead (PBCP_SHOTS: a directory). */
  const shot = async (name: string) => {
    await page.evaluate(() => {
      const t = document.querySelector('[data-tasks]')!;
      scrollTo(0, scrollY + t.getBoundingClientRect().top - parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--masthead-h') || '0') - 44);
    });
    await new Promise((r) => setTimeout(r, 400));
    await page.screenshot({ path: `${process.env.PBCP_SHOTS}/${name}.png` });
  };

  /** Three tasks: one overdue (its day was yesterday), one due later today at a time, one with neither. */
  async function threeTasks() {
    todoist = `Bearer ${await mintProducerToken(testDb(), { headId: OWNER, root: 'todoist' })}`;
    const at = new Date(Math.min(Date.now() + 2 * 3_600_000, Date.parse(`${today()}T23:45:00Z`))).toISOString().replace(/\.\d+Z$/, 'Z');
    await call('POST', '/api/test', { body: { clock: `${yesterday()}T09:00:00Z` } });
    await put(ids.bins, { title: 'Put the bins out', summary: 'Grey bin this week.', about: yesterday(), labels: ['home'], source: { url: 'https://todoist.example/task/1' } });
    await call('POST', '/api/test', { body: { clock: null } });
    await put(ids.pass, { title: 'Renew the passport', summary: 'Form and photo at the town hall.', at, labels: ['errands'], source: { url: 'https://todoist.example/task/2' } });
    await put(ids.dentist, { title: 'Call the dentist', body: 'To move the appointment to next week.\n\n- Ask for a morning\n- Mention the crown', actions: ['tomorrow'], source: { url: 'https://todoist.example/task/3' } });
    for (const id of Object.values(ids)) await until(async () => (await row(id)).renderedHtml !== null);
  }

  it('lists the day’s tasks under the schedule, as on a wide screen, overdue first and marked with their day; never among the decisions; a timed one is also a schedule marker, not a second row', async () => {
    await threeTasks();
    await page.setViewport({ width: 360, height: 844 });
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('[data-tasks]');
    expect(await page.$eval('[data-tasks] h3', (h) => h.textContent)).toBe('Tasks · 3 open, 1 overdue');
    // The decisions, the schedule, the tasks under it, then the updates: the broadsheet's right column, in one.
    expect(await page.evaluate(() => {
      const els = ['article[data-kind="decision"]', '[data-schedule]', '[data-tasks]', 'article.update-row'].map((s) => document.querySelector(s)!);
      return els.every((e, i) => i === 0 || !!(els[i - 1]!.compareDocumentPosition(e) & Node.DOCUMENT_POSITION_FOLLOWING));
    })).toBe(true);
    expect(await page.$$eval('[data-overdue] article', (as) => as.map((a) => a.getAttribute('data-card')))).toEqual([ids.bins]);
    expect(await page.$$eval('[data-due-tasks] article', (as) => as.map((a) => a.getAttribute('data-card')))).toEqual([ids.pass, ids.dentist]);
    expect(await page.$eval('[data-due-heading]', (h) => h.textContent)).toBe('Today'); // under "Overdue", its own heading
    const day = new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }).formatToParts(new Date(`${yesterday()}T00:00:00Z`));
    const part = (t: string) => day.find((p) => p.type === t)!.value;
    expect(await page.$eval(`${taskRow(ids.bins)} [data-due]`, (d) => d.textContent)).toBe(`${part('weekday')} ${part('day')} ${part('month')}`);
    expect(await page.$eval(`${taskRow(ids.pass)} [data-due]`, (d) => d.textContent)).toMatch(/^\d\d:\d\d$/);
    expect(await page.$(`${taskRow(ids.dentist)} [data-due]`)).toBeNull();
    // Title, lead, the first label and the source host, on one line.
    expect(await page.$eval(taskRow(ids.pass), (a) => a.textContent)).toMatch(/Renew the passport — Form and photo at the town hall\.·?errands/);
    // On a phone the source is its arrow, to the task's own page in the tool.
    expect(await page.$eval(`${taskRow(ids.pass)} [data-source-icon]`, (a) => [a.getAttribute('href'), a.getAttribute('target')])).toEqual(['https://todoist.example/task/2', '_blank']);
    const heights = await page.$$eval('[data-tasks] article[data-kind="task"] > div:first-child', (ds) => ds.map((d) => d.getBoundingClientRect().height));
    for (const h of heights) expect(h).toBeLessThan(32);
    // None is a decision; the timed one is a marker on the schedule that links to its row, and has one row.
    expect(await page.$$(`article[data-kind="decision"][data-card^="todoist:"]`)).toEqual([]);
    expect(await page.$$eval(`article[data-card="${ids.pass}"]`, (as) => as.length)).toBe(1);
    expect(await page.$eval(`[data-schedule] [data-marker="${ids.pass}"]`, (a) => a.getAttribute('href'))).toBe(`#brief-${ids.pass}`);
    // On the schedule's rail, as on a wide screen: the ring centred on the dots, the time where the schedule's starts.
    expect(await page.evaluate((id) => {
      const box = (e: Element) => e.getBoundingClientRect();
      const row = document.querySelector(`article[data-card="${id}"]`)!;
      const ring = box(row.querySelector('[data-done-control]')!);
      const dot = box(document.querySelector(`[data-rail-entry="${id}"] > span`)!);
      const [due, time] = [box(row.querySelector('[data-due]')!), box(document.querySelector(`[data-marker="${id}"] time`)!)];
      return { dotCentre: Math.abs(ring.left + ring.width / 2 - (dot.left + dot.width / 2)) <= 2, timesAlign: Math.abs(due.left - time.left) <= 2 };
    }, ids.pass)).toEqual({ dotCentre: true, timesAlign: true });
    if (process.env.PBCP_SHOTS) await shot('tasks-360');
    expect(errors).toEqual([]);
  });

  it('on a wide screen stands in the right column, under the schedule and above the updates; the decisions keep the left', async () => {
    await threeTasks();
    await page.setViewport({ width: 1280, height: 900 });
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('[data-tasks]');
    const at = await page.evaluate(() => {
      const box = (sel: string) => document.querySelector(sel)!.getBoundingClientRect();
      const [tasks, schedule, decision, update] = [box('[data-tasks]'), box('[data-schedule]'), box('article[data-kind="decision"]'), box('article.update-row')];
      return { right: tasks.left > decision.right, underSchedule: tasks.top >= schedule.bottom, aboveUpdates: tasks.bottom <= update.top, sameColumn: Math.abs(tasks.left - schedule.left) < 60 };
    });
    expect(at).toEqual({ right: true, underSchedule: true, aboveUpdates: true, sameColumn: true });
    // Set as the schedule above it: the title in the agenda's size, the time in its time's.
    const size = (sel: string) => page.$eval(sel, (e) => getComputedStyle(e).fontSize);
    expect(await size(`${taskRow(ids.pass)} [data-task-line]`)).toBe(await size(`[data-marker="${ids.pass}"] span.truncate`));
    expect(await size(`${taskRow(ids.pass)} [data-due]`)).toBe(await size(`[data-marker="${ids.pass}"] time`));
    // One column with the schedule: the ring centred on the dots' line and no larger than one, the times starting where
    // the schedule's do, and the link ending where the row does (no room left over for a hidden label).
    const fit = await page.evaluate((id) => {
      const box = (e: Element) => e.getBoundingClientRect();
      const row = document.querySelector(`article[data-card="${id}"]`)!;
      const ring = box(row.querySelector('[data-done-control]')!);
      const dot = box(document.querySelector(`[data-rail-entry="${id}"] > span`)!);
      const [due, time] = [box(row.querySelector('[data-due]')!), box(document.querySelector(`[data-marker="${id}"] time`)!)];
      return {
        ring: Math.round(ring.width), dotCentre: Math.abs(ring.left + ring.width / 2 - (dot.left + dot.width / 2)) <= 2,
        timesAlign: Math.abs(due.left - time.left) <= 2, linkAtEnd: Math.abs(box(row.querySelector('[data-source-icon]')!).right - box(row).right) <= 1,
      };
    }, ids.pass);
    expect(fit).toEqual({ ring: 12, dotCentre: true, timesAlign: true, linkAtEnd: true });
    if (process.env.PBCP_SHOTS) {
      await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }]);
      await new Promise((r) => setTimeout(r, 600)); // past the theme's transition
      await page.screenshot({ path: `${process.env.PBCP_SHOTS}/tasks-wide.png` });
    }
    expect(errors).toEqual([]);
  });

  it('records done with the circle, and the row stays, ticked and dimmed, after the brief loads again; tapping the line opens the card in place with Done primary', async () => {
    await threeTasks();
    await page.setViewport({ width: 360, height: 844 });
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    // Opened in place: the body, Done the one primary control, the listed action beside it, Dismiss, a comment.
    await press(await page.waitForSelector(`${taskRow(ids.dentist)} [data-task-line]`));
    await page.waitForSelector(`${taskRow(ids.dentist)} [data-task-open]`);
    expect(await page.$eval(`${taskRow(ids.dentist)} [data-task-open]`, (d) => d.textContent)).toContain('Mention the crown');
    expect(await page.$eval(`${taskRow(ids.dentist)} [data-task-open]`, (d) => d.textContent)).not.toContain('To move the appointment'); // the lead, once, on the line
    expect(await page.$$eval(`${taskRow(ids.dentist)} [data-task-open] button[data-action]`, (bs) => bs.map((b) => [b.getAttribute('data-action'), b.hasAttribute('data-primary')]))).toEqual([['done', true], ['tomorrow', false], ['dismissed', false]]);
    expect(await page.$(`${taskRow(ids.dentist)} .comment`)).not.toBeNull();
    if (process.env.PBCP_SHOTS) await shot('tasks-360-open');
    await press(await page.$(`${taskRow(ids.dentist)} [data-task-line]`)); // closed again

    await press(await page.$(`${taskRow(ids.pass)} [data-done-control]`));
    await until(async () => (await row(ids.pass)).decision === 'done');
    expect((await row(ids.pass)).state).toBe('decided');
    await page.waitForSelector(`${taskRow(ids.pass)} [data-done-control][aria-checked="true"]`);
    expect(await page.$eval('[data-tasks] h3', (h) => h.textContent)).toBe('Tasks · 2 open, 1 overdue');
    await page.reload({ waitUntil: 'networkidle0' });
    await page.waitForSelector(`${taskRow(ids.pass)} [data-done-control][aria-checked="true"]`);
    expect(await page.$eval(taskRow(ids.pass), (a) => getComputedStyle(a).opacity)).toBe('0.6');
    expect(await page.$eval(`${taskRow(ids.pass)} [data-task-closed]`, (s) => s.textContent)).toMatch(/— Done · \d\d:\d\d$/);
    expect(errors).toEqual([]);
  });

  it('shows a task its producer closed ticked, with the producer’s words, for the rest of the day; then it drops', async () => {
    await threeTasks();
    await call('PUT', cardPath('todoist:task:bins:done'), { auth: todoist, body: card('todoist:task:bins:done', { kind: 'artifact', urgency: 'log', title: 'Done in Todoist', body: 'Completed in Todoist.', supersedes: ids.bins }) });
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    await page.waitForSelector(`${taskRow(ids.bins)} [data-done-control][aria-checked="true"]`);
    expect(await page.$eval(`${taskRow(ids.bins)} [data-task-closed]`, (s) => s.textContent)).toBe(' — Done in Todoist');
    expect(await page.$eval('[data-tasks] h3', (h) => h.textContent)).toBe('Tasks · 2 open');
    // The head's next day: it has dropped.
    await call('POST', '/api/test', { body: { clock: new Date(Date.now() + 86_400_000).toISOString().replace(/\.\d+Z$/, 'Z') } });
    expect(((await call('GET', '/api/me/brief', { auth: `Session ${session.access_token}` })).body.tasks as Array<{ id: string }>).map((t) => t.id)).not.toContain(ids.bins);
    await call('POST', '/api/test', { body: { clock: null } });
    expect(errors).toEqual([]);
  });

  it('marks done with a swipe right and dismisses with a swipe left, each behind the undo; the swipe does not move the day', async () => {
    await threeTasks();
    await page.setViewport({ width: 390, height: 844, hasTouch: true, isMobile: true });
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    const swipe = async (sel: string, dx: number) => {
      const el = (await page.waitForSelector(sel))!;
      await el.evaluate((e) => e.scrollIntoView({ block: 'center' }));
      await new Promise((r) => setTimeout(r, 200));
      const box = (await el.boundingBox())!;
      const [x, y] = [box.x + box.width / 2 - dx / 2, box.y + box.height / 2];
      await page.touchscreen.touchStart(x, y);
      for (let i = 1; i <= 6; i++) await page.touchscreen.touchMove(x + (dx * i) / 6, y);
      await page.touchscreen.touchEnd();
    };
    await swipe(taskRow(ids.dentist), 160);
    await page.waitForSelector('.toast');
    expect(await page.$eval('.toast', (t) => t.textContent)).toContain('Done: Call the dentist');
    expect(await page.$eval('main', (m) => m.getAttribute('data-brief-day'))).toBe(today()); // still today
    await until(async () => (await row(ids.dentist)).decision === 'done', 8000);
    await swipe(taskRow(ids.bins), -160);
    await until(async () => (await row(ids.bins)).decision === 'dismissed', 8000);
    expect(await page.$eval('main', (m) => m.getAttribute('data-brief-day'))).toBe(today());
    expect(errors).toEqual([]);
  });

  it('on its own page: Done the primary control, its listed actions beside it, and the decision log below once done', async () => {
    await threeTasks();
    await page.goto(`${headUrl()}/card/${encodeURIComponent(ids.dentist)}`, { waitUntil: 'networkidle0' });
    const page_ = 'main[data-card-page] article[data-kind="task"]';
    await page.waitForSelector(`${page_} button[data-action="done"]`);
    expect(await page.$$eval(`${page_} button[data-action]`, (bs) => bs.map((b) => [b.textContent, b.hasAttribute('data-primary')]))).toEqual([['Done', true], ['tomorrow', false], ['Dismiss', false]]);
    expect(await page.$eval(page_, (a) => a.textContent)).toContain('Mention the crown');
    await press(await page.$(`${page_} button[data-action="tomorrow"]`));
    await until(async () => (await row(ids.dentist)).decision === 'tomorrow');
    await page.reload({ waitUntil: 'networkidle0' });
    await page.waitForSelector('[data-decision-log], table');
    expect(await page.$eval('main[data-card-page]', (m) => m.textContent)).toMatch(/tomorrow/);
    expect(await page.$(`${page_} button[data-action]`)).toBeNull();
    expect(errors).toEqual([]);
  });
});

describe('sensitivity (RFC 0.9 §4.1, §4.5 "Identifying again", §9)', () => {
  const shots = process.env.PBCP_SHOTS;

  /** A passkey for the head in the browser's own virtual authenticator, registered through /signin's enrolment. */
  async function browserPasskey() {
    const cdp = await page.createCDPSession();
    await cdp.send('WebAuthn.enable');
    await cdp.send('WebAuthn.addVirtualAuthenticator', {
      options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
    });
    const { enrollmentToken } = await import('../../lib/auth/enroll');
    await page.evaluate(() => localStorage.removeItem('pbcp.session'));
    await page.goto(`${headUrl()}/signin?enroll=${encodeURIComponent(await enrollmentToken(OWNER))}`, { waitUntil: 'networkidle0' });
    await (await page.waitForSelector('xpath/.//button[contains(., "Create a passkey")]'))!.click();
    await page.waitForFunction(() => location.pathname === '/brief', { timeout: 10_000 });
  }

  it('says beside a confirm card’s controls that confirming asks for the passkey, asks for it, then records the decision', async () => {
    const bank = `Bearer ${await mintProducerToken(testDb(), { headId: OWNER, root: 'bank' })}`;
    await call('PUT', cardPath('bank:wire:1'), { auth: bank, body: card('bank:wire:1', {
      title: 'Wire DKK 40,000 to the lawyer',
      summary: 'The deposit for the flat, due Friday.',
      sensitivity: 'confirm',
      actions: [{ id: 'send', label: 'Send it', default: true }, 'reject'],
    }) });
    await call('PUT', cardPath('bank:statement:1'), { auth: bank, body: card('bank:statement:1', { title: 'Card statement', summary: 'October, 41 lines.', sensitivity: 'private' }) });
    await until(async () => (await row('bank:wire:1')).renderedHtml !== null);
    await browserPasskey();
    await page.setViewport({ width: 360, height: 844 });
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });

    const wire = (await decisionCard('Wire DKK 40,000'))!;
    expect(await wire.$eval('[data-confirm-note]', (p) => p.textContent)).toBe('Confirming asks for your passkey.');
    // A private card is shown in full inside the signed-in brief, with no note: deciding it needs nothing more.
    const statement = (await decisionCard('Card statement'))!;
    expect(await statement.evaluate((a) => a.textContent)).toMatch(/October, 41 lines/);
    expect(await statement.$('[data-confirm-note]')).toBeNull();
    if (shots) {
      await wire.evaluate((e) => e.scrollIntoView({ block: 'center' }));
      await new Promise((r) => setTimeout(r, 300));
      await page.screenshot({ path: `${shots}/confirm-card-360.png` });
    }

    await press(await wire.$('[data-action="send"]'));
    await page.waitForSelector('[data-step-up]');
    expect(await page.$eval('[data-step-up]', (d) => d.textContent)).toMatch(/Confirm it’s you.*“Wire DKK 40,000 to the lawyer” asks you to confirm with your passkey/);
    // Nothing is recorded while the prompt is open.
    expect((await row('bank:wire:1')).state).toBe('open');
    if (shots) {
      await new Promise((r) => setTimeout(r, 300));
      await page.screenshot({ path: `${shots}/step-up-360.png` });
    }
    await (await page.$('[data-step-up-confirm]'))!.click();
    await until(async () => (await row('bank:wire:1')).state === 'decided');
    const [logged] = await testDb().select().from(decisionLog).where(and(eq(decisionLog.headId, OWNER), eq(decisionLog.cardId, 'bank:wire:1')));
    expect(logged).toMatchObject({ decision: 'send' });
    expect(errors).toEqual([]);
  });

  it('runs the undo window before the passkey: nothing is asked for a decision that might still be undone', async () => {
    const bank = `Bearer ${await mintProducerToken(testDb(), { headId: OWNER, root: 'bank' })}`;
    await call('PUT', cardPath('bank:wire:3'), { auth: bank, body: card('bank:wire:3', { title: 'Wire DKK 1,200', sensitivity: 'confirm', actions: [{ id: 'send', label: 'Send it', default: true }, 'reject'] }) });
    await until(async () => (await row('bank:wire:3')).renderedHtml !== null);
    await browserPasskey();
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    // Undone inside the window: no prompt at all, nothing recorded.
    await press(await (await decisionCard('Wire DKK 1,200'))!.$('[data-action="send"]'));
    await (await page.waitForSelector('xpath/.//div[contains(@class,"toast")]//button[.="Undo"]'))!.click();
    await new Promise((r) => setTimeout(r, 4500));
    expect(await page.$('[data-step-up]')).toBeNull();
    expect((await row('bank:wire:3')).state).toBe('open');
    // Let the window close: then, and only then, the passkey.
    const at = Date.now();
    await press(await (await decisionCard('Wire DKK 1,200'))!.$('[data-action="send"]'));
    await new Promise((r) => setTimeout(r, 2500));
    expect(await page.$('[data-step-up]')).toBeNull();
    await page.waitForSelector('[data-step-up]');
    expect(Date.now() - at).toBeGreaterThanOrEqual(3900);
    expect((await row('bank:wire:3')).state).toBe('open');
    await (await page.$('[data-step-up-confirm]'))!.click();
    await until(async () => (await row('bank:wire:3')).decision === 'send');
    expect(errors).toEqual([]);
  });

  it('records nothing when the prompt is cancelled', async () => {
    const bank = `Bearer ${await mintProducerToken(testDb(), { headId: OWNER, root: 'bank' })}`;
    await call('PUT', cardPath('bank:wire:2'), { auth: bank, body: card('bank:wire:2', { title: 'Wire DKK 900', sensitivity: 'confirm' }) });
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    await press(await (await decisionCard('Wire DKK 900'))!.$('[data-action="approve"]'));
    await page.waitForSelector('[data-step-up]');
    await (await page.$('[data-step-up-cancel]'))!.click();
    await page.waitForSelector('[data-step-up]', { hidden: true });
    expect((await row('bank:wire:2')).state).toBe('open');
    expect(await (await decisionCard('Wire DKK 900'))!.evaluate((a) => a.textContent)).toMatch(/confirm with your passkey to decide this card/);
  });

  it('sets a sensitivity floor per producer and per label in Settings → Producers, and for every card in Preferences', async () => {
    await mintProducerToken(testDb(), { headId: OWNER, root: 'bank' });
    const bank = `Bearer ${await mintProducerToken(testDb(), { headId: OWNER, root: 'mail' })}`;
    await call('PUT', cardPath('mail:a:1'), { auth: bank, body: card('mail:a:1', { labels: ['finance'] }) });
    await page.setViewport({ width: 360, height: 844 });
    await page.goto(`${headUrl()}/settings/producers`, { waitUntil: 'networkidle0' });
    await page.select('[aria-label="Sensitivity floor for bank"]', 'confirm');
    await until(async () => (await call('GET', '/api/me/producers', { auth: `Session ${session.access_token}` })).body.producers.find((p: { root: string }) => p.root === 'bank')?.sensitivity_floor === 'confirm');
    await page.select('[aria-label="Sensitivity floor for label finance"]', 'private');
    await until(async () => (await call('GET', '/api/me/settings/labels', { auth: `Session ${session.access_token}` })).body.labels[0]?.sensitivity_floor === 'private');
    expect(await page.$eval('[aria-label="Sensitivity floor for bank"]', (s) => (s as HTMLSelectElement).value)).toBe('confirm');
    // No horizontal overflow at a phone's width with the extra select.
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    if (shots) {
      await page.evaluate(() => document.querySelector('[data-producer-floor="bank"]')!.scrollIntoView({ block: 'center' }));
      await new Promise((r) => setTimeout(r, 300));
      await page.screenshot({ path: `${shots}/producers-floor-360.png` });
    }
    await page.goto(`${headUrl()}/settings/preferences`, { waitUntil: 'networkidle0' });
    await page.select('[aria-label="Sensitivity floor for every card"]', 'private');
    await until(async () => (await call('GET', '/api/me/settings', { auth: `Session ${session.access_token}` })).body.sensitivity_floor === 'private');
    expect(errors).toEqual([]);
  });
});

describe('brief folds (RFC 0.9 §8, §9)', () => {
  const shots = process.env.PBCP_SHOTS;
  const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000).toISOString().replace(/\.\d+Z$/, 'Z');
  const fold = (text: string) => page.$(`xpath/.//span[@data-fold][button[contains(., "${text}")]]`);
  const shoot = async (sel: string, name: string) => {
    await page.evaluate((s) => document.querySelector(s)!.scrollIntoView({ block: 'center' }), sel);
    await new Promise((r) => setTimeout(r, 400));
    await page.screenshot({ path: `${shots}/${name}.png` });
  };

  it('shows a fold as one line in the paragraph that opens in place to its cards, each linked; it offers no control, and the decisions below are unchanged', async () => {
    const hermes = `Bearer ${await mintProducerToken(testDb(), { headId: OWNER, root: 'hermes' })}`;
    await putFoldDay(minutesAgo(20), hermes);
    await call('POST', '/api/test', { body: { clock: null } });
    await page.setViewport({ width: 360, height: 844 });
    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('[data-fold]');
    const mail = (await fold('the mail reader'))!;
    expect(await mail.$eval('button', (b) => [b.textContent, b.getAttribute('aria-expanded')])).toEqual(['6 the mail reader proposes archiving', 'false']);
    expect(await mail.$('[data-fold-cards]')).toBeNull();
    // The goalpath decision is alone under its default, so it is named with its lead, not folded (a fold needs two).
    expect(await page.$eval('.daily-paragraph p', (p) => p.textContent)).toMatch(/^9 decisions: When should M4 ship\? — Evidence; Reply to Anna — Anna asks whether the invoice can wait until the 20th; Join the offsite — Two days in Aarhus from the 14th, travel booked by the office; 6 the mail reader proposes archiving\.$/);
    expect(await page.$$('[data-fold]')).toHaveLength(1);
    if (shots) await shoot('.daily-paragraph', 'fold-360-collapsed');

    await press(await mail.$('button'));
    await page.waitForSelector('[data-fold-open] [data-fold-cards]');
    expect(await mail.$$eval('[data-fold-cards] a', (as) => as.map((a) => [a.textContent, decodeURIComponent(new URL((a as HTMLAnchorElement).href).pathname)]))).toEqual(
      ['Order receipt', 'Weekly newsletter', 'Shipping update', 'Password reset', 'Event reminder', 'Bank statement'].map((t, i) => [t, `/card/mail:inbox:${i + 1}`]),
    );
    expect(await mail.$$('[data-fold-cards] button, [data-fold-cards] [data-action]')).toHaveLength(0); // no control of its own
    if (shots) await shoot('.daily-paragraph', 'fold-360-expanded');
    // Each folded card is still a decision of its own, with its own actions.
    expect(await page.$$eval('article[data-kind="decision"]', (as) => as.length)).toBe(9);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(errors).toEqual([]);
  });

  it('a label set to count in Settings → Producers: its tasks under a collapsed Routine group, ticked from there, and counted as routine in the paragraph', async () => {
    const todo = `Bearer ${await mintProducerToken(testDb(), { headId: OWNER, root: 'todo' })}`;
    const today = new Date().toISOString().slice(0, 10);
    await call('PUT', cardPath('todo:task:pass'), { auth: todo, body: card('todo:task:pass', { kind: 'task', title: 'Renew the passport', about: today }) });
    for (const n of [1, 2, 3, 4, 5]) await call('PUT', cardPath(`todo:task:pill${n}`), { auth: todo, body: card(`todo:task:pill${n}`, { kind: 'task', title: `Supplement ${n}`, about: today, labels: ['supplements'] }) });
    await page.setViewport({ width: 360, height: 844 });
    await page.goto(`${headUrl()}/settings/producers`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('[data-fold-policy="supplements"]');
    await page.select('[data-fold-policy="supplements"]', 'count');
    await until(async () => (await call('GET', '/api/me/settings/labels', { auth: `Session ${session.access_token}` })).body.labels.find((l: { label: string }) => l.label === 'supplements')?.fold_policy === 'count');
    await until(async () => (await page.$eval('[data-fold-policy="supplements"]', (s) => (s as HTMLSelectElement).value)) === 'count');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    if (shots) await shoot('[data-fold-policy="supplements"]', 'producers-fold-policy-360');

    await page.goto(`${headUrl()}/brief`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('[data-routine-toggle]');
    expect(await page.$eval('[data-tasks] h3', (h) => h.textContent)).toBe('Tasks · 1 open');
    expect(await page.$eval('[data-routine-toggle]', (b) => [b.textContent, b.getAttribute('aria-expanded')])).toEqual(['▸ Routine (5)', 'false']);
    expect(await page.$('[data-routine-tasks]')).toBeNull();
    expect(await page.$$eval('.daily-paragraph p', (ps) => ps.map((p) => p.textContent))).toContain('Tasks: 1 due and 5 routine.');
    await press(await page.$('[data-routine-toggle]'));
    await page.waitForSelector('[data-routine-tasks] article[data-kind="task"]');
    expect(await page.$$eval('[data-routine-tasks] article', (as) => as.map((a) => a.getAttribute('data-card')))).toEqual([1, 2, 3, 4, 5].map((n) => `todo:task:pill${n}`));
    await press(await page.$('[data-routine-tasks] article[data-card="todo:task:pill1"] [data-done-control]'));
    await until(async () => (await row('todo:task:pill1')).decision === 'done');
    await page.waitForSelector('[data-routine-tasks] article[data-card="todo:task:pill1"] [data-done-control][aria-checked="true"]');
    expect(await page.$eval('[data-routine-toggle]', (b) => b.textContent)).toBe('▾ Routine (4)');
    expect(errors).toEqual([]);
  });
});
