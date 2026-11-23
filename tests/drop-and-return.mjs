// The reason the lobby was removed: when the person who created the room lost
// their connection, they came back to a room they had to knock on. Now a drop
// is just a drop -- the one who dropped rejoins by itself, the one who stayed
// keeps the seat warm, and nobody presses anything.
import { launch, newPeer, open, view, inCall, waitFor, ok, newRoom, sleep, BASE } from './lib.mjs';

const room = newRoom('drop');
const LONG = process.env.SKIP_LONG !== '1';
console.log(`drop-and-return  ${BASE}/${room}`);
const browser = await launch();
try {
  const creator = await newPeer(browser, { name: 'creator' });
  const guest = await newPeer(browser, { name: 'guest', viewport: { width: 390, height: 844 } });
  await open(creator, room);
  await waitFor(async () => (await view(creator)).title === 'Ждём собеседника', { label: 'creator waiting' });
  await open(guest, room);
  ok('call is up', !!(await inCall(creator, 1)) && !!(await inCall(guest, 1)));

  const noDoor = async (label) => {
    const [c, g] = [await view(creator), await view(guest)];
    ok(`${label}: nobody was asked to admit or knock`, !c.lobbyWords && !g.lobbyWords
      && ![...c.wsIn, ...g.wsIn].some((m) => /knock|awaiting_approval|host_/.test(m)));
  };

  // 1. The creator's socket closes (network blip seen by both ends).
  await creator.page.evaluate(() => window.__t.closeLastSocket());
  const away = await waitFor(async () => { const v = await view(guest); return v.title === 'У собеседника прервалась связь' ? v : null; }, { timeout: 5000, every: 50, label: 'guest sees peer-away' });
  ok('guest is told the other side dropped, and stays in the room', !!away);
  ok('creator is back in the call by itself', !!(await inCall(creator, 1)));
  ok('guest is back in the call without touching anything', !!(await inCall(guest, 1)));
  ok('guest was told "lost", then saw the creator rejoin', (await view(guest)).wsIn.join(',').includes('peer_left:lost,peer_joined'));
  await noDoor('after a closed socket');

  // 2. The creator's connection dies silently: the server still holds the old
  //    seat (a ghost) when the creator's new socket arrives.
  await creator.page.evaluate(() => window.__t.ghostLastSocket());
  ok('creator rejoins over its own ghost', !!(await waitFor(async () => (await view(guest)).wsIn.join(',').includes('peer_left:replaced,peer_joined'), { label: 'guest sees replacement' })));
  ok('both are in the call again, one tile each (no ghost twin)', !!(await inCall(creator, 1)) && !!(await inCall(guest, 1)));
  await noDoor('after a silent drop');

  // 3. Same for the guest dropping -- there is no role, so no difference.
  await guest.page.evaluate(() => window.__t.closeLastSocket());
  ok('guest drops and returns the same way', !!(await inCall(guest, 1)) && !!(await inCall(creator, 1)));
  await noDoor('after the guest dropped');

  // 4. The creator reloads the page mid-call.
  await creator.page.reload({ waitUntil: 'domcontentloaded' });
  ok('creator reloads the page and is straight back in', !!(await inCall(creator, 1)) && !!(await inCall(guest, 1)));
  ok('guest never saw the call end', (await view(guest)).title !== 'Собеседник завершил звонок' && !(await view(guest)).overlay);
  await noDoor('after a reload');

  // 5. The creator opens the link in a second tab: the new tab takes the seat,
  //    the old one steps aside, and the guest still sees exactly one person.
  const tab2 = await newPeer(browser, { name: 'creator-tab2', context: creator.ctx });
  await open(tab2, room);
  ok('second tab of the same browser takes the seat over', !!(await inCall(tab2, 1)));
  ok('old tab steps aside', !!(await waitFor(async () => (await view(creator)).title === 'Звонок открыт в другом окне', { label: 'replaced screen' })));
  ok('guest still has one tile, no twin', !!(await inCall(guest, 1)));
  await noDoor('after a second tab');
  await creator.page.close();
  creator.page = tab2.page;

  if (LONG) {
    // 6. The creator goes for good (tab closed): the guest holds the room for
    //    a while, then is let go rather than left on camera in an empty room.
    await creator.page.close();
    ok('guest waits for the creator at first', !!(await waitFor(async () => (await view(guest)).title === 'У собеседника прервалась связь', { timeout: 8000, label: 'peer-away' })));
    console.log('  (waiting out the 90 s return window...)');
    ok('...and is released when the creator does not return', !!(await waitFor(async () => (await view(guest)).title === 'Собеседник не вернулся', { timeout: 100000, every: 1000, label: 'gone screen' })));

    // 7. The creator opens the link again, into the room they created, with
    //    the guest coming back in: still no door.
    const again = await newPeer(browser, { name: 'creator', context: creator.ctx });
    await open(again, room);
    ok('creator re-enters the empty room without asking anyone', !!(await waitFor(async () => (await view(again)).title === 'Ждём собеседника', { label: 'creator waiting again' })));
    await guest.page.click('button:has-text("Войти снова")');
    ok('guest re-enters and the call resumes', !!(await inCall(again, 1)) && !!(await inCall(guest, 1)));
    const [c, g] = [await view(again), await view(guest)];
    ok('re-entry: nobody was asked to admit or knock', !c.lobbyWords && !g.lobbyWords && ![...c.wsIn, ...g.wsIn].some((m) => /knock|awaiting_approval|host_/.test(m)));

    // 8. A deliberate hang-up is still the end of the call for the other side.
    await again.page.click('button.hangup');
    ok('hang-up ends the call for the other side at once', !!(await waitFor(async () => (await view(guest)).title === 'Собеседник завершил звонок', { timeout: 8000, label: 'ended screen' })));
  } else {
    await creator.page.click('button.hangup');
    ok('hang-up ends the call for the other side at once', !!(await waitFor(async () => (await view(guest)).title === 'Собеседник завершил звонок', { timeout: 8000, label: 'ended screen' })));
  }
  await sleep(300);
} finally {
  await browser.close();
}
