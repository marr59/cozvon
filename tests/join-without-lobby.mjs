// No lobby, no host: whoever opens the link is in the room. Checks two people
// joining with nobody admitting anybody, a third one, the join bell, and a full
// room turning the next person away without disturbing those inside.
import { launch, newPeer, open, view, inCall, waitFor, wsPeer, ok, newRoom, sleep, BASE } from './lib.mjs';

const room = newRoom('join');
console.log(`join-without-lobby  ${BASE}/${room}`);
const browser = await launch();
const extras = [];
try {
  const a = await newPeer(browser, { name: 'A' });
  const b = await newPeer(browser, { name: 'B', viewport: { width: 390, height: 844 } });
  const c = await newPeer(browser, { name: 'C' });
  const d = await newPeer(browser, { name: 'D' });

  await open(a, room);
  ok('A alone: waiting for the other side', !!await waitFor(async () => (await view(a)).title === 'Ждём собеседника', { label: 'A waiting' }));
  await a.page.mouse.click(600, 300); // a gesture unlocks audio, as on any real page
  const oscBefore = (await view(a)).osc;

  await open(b, room);
  ok('A and B are in a call, nobody admitted anybody', !!(await inCall(a, 1)) && !!(await inCall(b, 1)));
  const va = await view(a); const vb = await view(b);
  ok('no lobby wording anywhere', !va.lobbyWords && !vb.lobbyWords);
  ok('server never spoke lobby', ![...va.wsIn, ...vb.wsIn].some((m) => /knock|awaiting_approval|host_/.test(m)), [...new Set([...va.wsIn, ...vb.wsIn])].join(','));
  ok('A heard the join bell', va.osc - oscBefore >= 4, `oscillators=${va.osc - oscBefore}`);

  await open(c, room);
  ok('third person walks in too', !!(await inCall(c, 2)) && !!(await inCall(a, 2)) && !!(await inCall(b, 2)));

  // Fill whatever seats are left with signaling-only peers, then one too many.
  const probe = await wsPeer(newRoom('probe'));
  const max = probe.answer.maxPeers;
  probe.close();
  ok('server reports its seat limit', Number.isInteger(max) && max >= 3, `maxPeers=${max}`);
  for (let i = 3; i < max; i++) {
    const p = await wsPeer(room);
    extras.push(p);
    if (!p.joined) ok(`filler ${i + 1} seated`, false);
  }
  const over = await wsPeer(room);
  extras.push(over);
  ok('one past the limit is refused with the limit', !over.joined && over.answer.type === 'room_full' && over.answer.maxPeers === max, JSON.stringify(over.answer));

  await open(d, room);
  const full = await waitFor(async () => { const v = await view(d); return v.title === 'Комната заполнена' ? v : null; }, { label: 'D full screen' });
  ok('D sees the "room is full" screen', !!full);
  const dText = await d.page.evaluate(() => document.body.innerText.replace(/\s+/g, ' '));
  ok('the screen names the limit and offers a retry', dText.includes(`максимум ${max}`) && dText.includes('Попробовать снова'), dText.slice(0, 140));

  // Tiles are people sending media: the two other browsers. The signaling-only
  // fillers hold seats but have no picture.
  const stillA = await view(a);
  ok('those inside are untouched by the refused join', stillA.tiles === 2 && !stillA.overlay && !!(await inCall(b, 2)), `A tiles=${stillA.tiles}`);

  // A seat frees up -> the retry gets in.
  await c.page.click('button.hangup');
  await sleep(800);
  await d.page.click('button:has-text("Попробовать снова")');
  ok('after someone leaves, the retry is seated', !!(await inCall(d, 2)) && !!(await inCall(a, 2)));
  ok('A and B stayed in the call through C hanging up', !(await view(a)).overlay && !(await view(b)).overlay && (await view(a)).title !== 'Собеседник завершил звонок');
} finally {
  extras.forEach((p) => p.close());
  await browser.close();
}
