// Front <-> back camera mid-call. The far side must keep the same track and
// the same call (no leave, no new producer) and simply start seeing the other
// camera; a failed switch must leave the previous camera running.
import { launch, newPeer, open, view, inCall, remoteVideos, waitFor, ok, newRoom, sleep, BASE } from './lib.mjs';

const room = newRoom('cam');
console.log(`camera-switch  ${BASE}/${room}`);
const browser = await launch();
const sees = (peer, color) => waitFor(async () => {
  const [v] = await remoteVideos(peer, { settleMs: 500 });
  return v && v.color === color && v.moving ? v : null;
}, { timeout: 12000, label: `${peer.name} sees ${color}` });
const switchCam = async (peer) => {
  await peer.page.click('button.switch-cam');
  await waitFor(async () => (await view(peer)).switchDisabled === false, { timeout: 8000, label: 'switch finished' });
};
try {
  // A phone: two cameras, and (like a real phone) only one can run at a time.
  const phone = await newPeer(browser, { name: 'phone', viewport: { width: 390, height: 844 }, cameras: 2, exclusive: true });
  const desk = await newPeer(browser, { name: 'desk', cameras: 1 });
  await open(phone, room);
  await waitFor(async () => (await view(phone)).title === 'Ждём собеседника', { label: 'phone waiting' });
  await open(desk, room);
  ok('call is up', !!(await inCall(phone, 1)) && !!(await inCall(desk, 1)));

  ok('switch button on the two-camera device', (await view(phone)).switchButton === true);
  ok('no switch button on the one-camera device', (await view(desk)).switchButton === false);
  ok('front camera preview is mirrored', (await view(phone)).localMirrored === true);
  const before = await sees(desk, 'red');
  ok('far side sees the front camera', !!before, JSON.stringify(before));
  const wsBefore = (await view(desk)).wsIn.length;

  // --- to the back camera
  await switchCam(phone);
  const back = await sees(desk, 'blue');
  ok('far side now sees the back camera', !!back, JSON.stringify(back));
  ok('same remote track, still live (no renegotiation)', !!back && back.trackId === before.trackId && back.state === 'live');
  ok('picture took the new camera\'s shape', !!back && back.w === 640 && back.h === 360, back && `${back.w}x${back.h}`);
  const quiet = (await view(desk)).wsIn.slice(wsBefore);
  ok('far side got no signaling at all for the switch', quiet.length === 0, quiet.join(','));
  let v = await view(phone);
  ok('back camera preview is NOT mirrored', v.localMirrored === false);
  ok('old camera was released (one capture running)', v.liveVideo === 1, `live=${v.liveVideo}`);
  ok('asked for the back camera by facing, video only (mic untouched)', v.gum.at(-1) === '{"audio":false,"video":{"facingMode":{"exact":"environment"}}}', v.gum.at(-1));
  ok('no error shown, call not interrupted', v.notice === '' && !v.overlay && !(await view(desk)).overlay);

  // --- swapped windows: my own picture in the grid follows the same rule
  await phone.page.click('.corner');
  await sleep(500);
  ok('swapped to the big view: back camera still unmirrored', (await view(phone)).selfTileMirrored === false);
  await phone.page.click('.corner');
  await sleep(500);

  // --- camera off survives a switch
  await phone.page.click('button:has-text("Камера вкл")');
  await waitFor(async () => (await view(desk)).cameraOffTiles === 1, { label: 'desk sees camera off' });
  await switchCam(phone);
  const enabled = await phone.page.evaluate(() => document.querySelector('video.local').srcObject.getVideoTracks()[0].enabled);
  ok('switching with the camera off keeps it off', enabled === false && (await view(desk)).cameraOffTiles === 1, `enabled=${enabled} offTiles=${(await view(desk)).cameraOffTiles}`);
  await sleep(1500);
  const dark = await desk.page.evaluate(() => {
    const vid = [...document.querySelectorAll('.tile video')].find((x) => !x.muted);
    const c = document.createElement('canvas'); c.width = 32; c.height = 32;
    const g = c.getContext('2d'); g.drawImage(vid, 0, 0, 32, 32);
    const [r, gr, b] = g.getImageData(16, 8, 1, 1).data;
    return r + gr + b;
  });
  ok('...and nothing but black reaches the far side', dark < 60, `rgb sum=${dark}`);
  await phone.page.click('button:has-text("Камера выкл")');
  ok('back on the front camera: far side sees it, preview mirrored again', !!(await sees(desk, 'red')) && (await view(phone)).localMirrored === true && (await view(desk)).cameraOffTiles === 0);
  ok('mic button state untouched', await phone.page.evaluate(() => [...document.querySelectorAll('.controls button')].some((b) => b.textContent === 'Микрофон вкл')));

  // --- failure: the other camera will not open
  await phone.page.evaluate(() => { window.__t.failNextCamera = true; });
  await switchCam(phone);
  v = await view(phone);
  ok('failed switch says so in plain words', v.notice.includes('Не получилось переключить камеру'), v.notice);
  const kept = await sees(desk, 'red');
  ok('previous camera is back on the wire, call intact', !!kept && kept.trackId === before.trackId && !v.overlay && !(await view(desk)).overlay);
  ok('preview still mirrored (still the front camera)', v.localMirrored === true && v.liveVideo === 1);
  ok('far side never saw the peer leave', !(await view(desk)).wsIn.some((m) => m.startsWith('peer_left')));

  // --- a reconnect keeps whichever camera was chosen
  await switchCam(phone);
  await sees(desk, 'blue');
  const gumBefore = (await view(phone)).gum.length;
  await phone.page.evaluate(() => window.__t.closeLastSocket());
  await inCall(phone, 1);
  ok('after a reconnect the back camera is still the one being sent', !!(await sees(desk, 'blue')) && (await view(phone)).localMirrored === false);
  const gumCount = (await view(phone)).gum.length;
  ok('reconnect did not re-ask for the camera', gumCount === gumBefore, `getUserMedia calls ${gumBefore} -> ${gumCount}`);

  // --- a desktop with two webcams (no facing mode) while sharing its screen
  const studio = await newPeer(browser, { name: 'studio', cameras: 2, desktop: true });
  await open(studio, room);
  ok('third participant in', !!(await inCall(studio, 2)));
  await studio.page.click('button:has-text("Показать экран")');
  const screenUp = () => desk.page.evaluate(() => { const s = document.querySelector('video.screen'); return !!s && s.videoWidth > 0 && !s.paused; });
  ok('screen share reaches the others', !!(await waitFor(screenUp, { label: 'screen on desk' })));
  const studioCam = async () => {
    const id = await studio.page.evaluate(() => window.__t.sockets.length); // touch page
    return desk.page.evaluate(() => {
      const out = [];
      for (const vid of document.querySelectorAll('.strip .tile video')) {
        if (!vid.videoWidth) continue;
        const c = document.createElement('canvas'); c.width = 32; c.height = 32;
        const g = c.getContext('2d'); g.drawImage(vid, 0, 0, 32, 32);
        const [r, , b] = g.getImageData(16, 8, 1, 1).data;
        out.push(r > 120 && b < 100 ? 'red' : b > 120 && r < 100 ? 'blue' : 'other');
      }
      return out.sort().join(',');
    });
  };
  // desk sees: phone (blue, back camera) + studio (red, first webcam)
  ok('before: strip shows phone=blue, studio=red', !!(await waitFor(async () => (await studioCam()) === 'blue,red', { label: 'strip colours' })), await studioCam());
  await switchCam(studio);
  ok('desktop switches to its second webcam by device', !!(await waitFor(async () => (await studioCam()) === 'blue,blue', { label: 'strip colours after' })), await studioCam());
  const sv = await view(studio);
  ok('desktop fell back from facing to deviceId', sv.gum.at(-1).includes('"deviceId":{"exact":"cam-back"}'), sv.gum.at(-1));
  ok('screen share kept running through the camera switch', await screenUp() && sv.notice === '');
} finally {
  await browser.close();
}
