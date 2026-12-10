// The interface follows the browser's language: Russian when Russian is among
// its languages, English for everybody else. On an English screen not one
// Russian letter may be left -- texts, tooltips, labels and the invitation
// that goes to the clipboard alike.
import { readFileSync, readdirSync } from 'fs';
import { launch, newPeer, open, view, inCall, waitFor, ok, newRoom, sleep, BASE } from './lib.mjs';

const room = newRoom('lang');
console.log(`language  ${BASE}/${room}`);

const CYRILLIC = /\p{Script=Cyrillic}/u;

// Statically: no on-screen text outside the dictionary (comments included).
const src = new URL('../packages/client/src/meet/', import.meta.url);
const stray = readdirSync(src).filter((f) => f !== 'i18n.ts' && CYRILLIC.test(readFileSync(new URL(f, src), 'utf8')));
ok('no Russian in the client outside i18n.ts', stray.length === 0, stray.join(','));

const browser = await launch();
/** Everything on the page a person could read, hover or hear read out. */
const readable = (peer) => peer.page.evaluate(() => [
  document.title,
  document.body.innerText,
  ...[...document.querySelectorAll('[title],[aria-label]')].flatMap((el) => [el.getAttribute('title') ?? '', el.getAttribute('aria-label') ?? '']),
].join('\n'));
const langOf = (peer) => peer.page.evaluate(() => ({ lang: document.documentElement.lang, title: document.title, h1: document.querySelector('h1')?.textContent }));
const allEnglish = async (peer, what) => {
  const text = await readable(peer);
  const hit = text.split('\n').find((l) => CYRILLIC.test(l));
  ok(`${what}: all English`, hit === undefined && text.trim().length > 0, hit ?? '');
};

try {
  // --- which language a browser gets
  for (const [locale, want] of [['ru-RU', 'ru'], ['ru', 'ru'], ['en-US', 'en'], ['de-DE', 'en'], ['rue', 'en']]) {
    const p = await newPeer(browser, { locale });
    await open(p, '');
    await p.page.waitForSelector('h1');
    const got = await langOf(p);
    ok(`browser in ${locale} -> ${want}`, got.lang === want && got.title === (want === 'ru' ? 'Созвон' : 'Cozvon') && got.h1 === got.title, JSON.stringify(got));
    if (want === 'en') await allEnglish(p, `start page in ${locale}`);
    await p.ctx.close();
  }
  // Several languages, Russian not the first of them.
  const bi = await newPeer(browser, { locale: 'en-US' });
  await bi.ctx.addInitScript(() => Object.defineProperty(navigator, 'languages', { get: () => ['en-US', 'ru-RU', 'ru', 'en'] }));
  await open(bi, '');
  await bi.page.waitForSelector('h1');
  ok('English first, Russian second -> Russian', (await langOf(bi)).lang === 'ru');
  await bi.ctx.close();

  // --- a call between an English and a Russian browser
  const en = await newPeer(browser, { name: 'en', locale: 'en-US', viewport: { width: 390, height: 844 }, cameras: 2, exclusive: true });
  const ru = await newPeer(browser, { name: 'ru', locale: 'ru-RU' });
  await open(en, room);
  ok('English: waiting', !!(await waitFor(async () => (await view(en)).title === 'Waiting for the other person', { label: 'en waiting' })));
  await allEnglish(en, 'waiting alone');
  await en.page.click('button:has-text("Copy link")');
  const invite = await en.page.evaluate(() => navigator.clipboard.readText()).catch((e) => `(${e.message})`);
  ok('English invitation, with the link', !CYRILLIC.test(invite) && invite.includes(`${BASE}/${room}`) && invite.includes('hop on a call'), invite.slice(0, 80).replace(/\n/g, ' '));

  await open(ru, room);
  ok('English and Russian are in one call', !!(await inCall(en, 1)) && !!(await inCall(ru, 1)));
  ok('the Russian side is in Russian', (await readable(ru)).includes('Микрофон вкл'));
  await allEnglish(en, 'in the call');

  await en.page.click('button:has-text("Mic on")');
  await en.page.click('button:has-text("Camera on")');
  await ru.page.click('button:has-text("Камера вкл")');
  await waitFor(async () => (await view(en)).cameraOffTiles === 1, { label: 'en sees camera off' });
  ok('switched off, in both languages', (await readable(en)).includes('Camera is off') && (await readable(en)).includes('Mic off') && (await readable(ru)).includes('Камера выключена'));
  await allEnglish(en, 'mic and cameras off');
  await en.page.click('button:has-text("Camera off")');

  await en.page.evaluate(() => { window.__t.failNextCamera = true; });
  await en.page.click('button.switch-cam');
  ok('failed camera switch, in English', !!(await waitFor(async () => (await view(en)).notice.startsWith('Couldn’t switch cameras'), { label: 'notice' })));
  await allEnglish(en, 'camera notice');

  await en.page.click('button:has-text("Share screen")');
  await waitFor(async () => (await readable(en)).includes('sharing your screen'), { label: 'sharing' });
  await allEnglish(en, 'sharing the screen');
  await en.page.click('button:has-text("Stop sharing")');

  await en.page.click('button:has-text("Take the floor")');
  await en.page.waitForSelector('.studio-panel');
  await allEnglish(en, 'studio panel');
  await en.page.click('button:has-text("Cancel")');
  await ru.page.click('button:has-text("Взять слово")');
  await ru.page.click('.studio-panel button.primary');
  ok('someone else has the floor, in English', !!(await waitFor(async () => { const x = await readable(en); return x.includes('Someone is playing') && x.includes('Studio audio from another participant'); }, { label: 'floor' })));
  await allEnglish(en, 'listening to studio audio');

  await ru.page.evaluate(() => window.__t.ghostLastSocket());
  await inCall(en, 1);
  await ru.page.click('button.hangup');
  ok('the other side hung up, in English', !!(await waitFor(async () => (await view(en)).title === 'The other person ended the call', { timeout: 8000, label: 'ended' })));
  await allEnglish(en, 'call ended');
  await en.page.click('button:has-text("Rejoin")');

  // --- the same browser in a second tab
  await waitFor(async () => (await view(en)).title === 'Waiting for the other person', { label: 'back in' });
  const tab2 = await newPeer(browser, { name: 'en-tab2', context: en.ctx });
  await open(tab2, room);
  ok('replaced, in English', !!(await waitFor(async () => (await view(en)).title === 'The call is open in another window', { label: 'replaced' })));
  await allEnglish(en, 'replaced');
  await tab2.page.close();

  // --- errors: a name the server refuses (its own message is Russian), no camera
  await open(en, '!!!');
  ok('bad room name, in English', !!(await waitFor(async () => (await readable(en)).includes('This room name isn’t valid'), { label: 'bad name' })));
  await allEnglish(en, 'bad room name');
  const blind = await newPeer(browser, { name: 'blind', locale: 'en-US' });
  await blind.ctx.addInitScript(() => { navigator.mediaDevices.getUserMedia = async () => { throw new DOMException('no', 'NotAllowedError'); }; });
  await open(blind, room);
  ok('no camera, in English', !!(await waitFor(async () => (await readable(blind)).includes('No access to the camera'), { label: 'denied' })));
  await allEnglish(blind, 'no camera');
  await sleep(200);
} finally {
  await browser.close();
}
