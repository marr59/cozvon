// Shared harness for the call e2e tests.
//
// Playwright is not a dependency of this repo (the box that builds it must
// never run an install), so it is loaded from wherever it already lives:
//   PLAYWRIGHT_DIR=/path/with/node_modules node tests/<test>.mjs
// BASE picks the target: a local build (http://localhost:5174) or production.
import { createRequire } from 'module';

const require = createRequire((process.env.PLAYWRIGHT_DIR ?? `${process.env.HOME}/conexa-meal`) + '/');
const { chromium } = require('playwright');

export const BASE = (process.env.BASE ?? 'http://localhost:5174').replace(/\/+$/, '');
export const WS_URL = process.env.WS_URL
  ?? (BASE.includes('localhost') ? 'ws://localhost:3002/callws' : BASE.replace(/^http/, 'ws') + '/callws');

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const newRoom = (tag) => `t-${tag}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;

let failed = 0;
export function ok(name, cond, extra = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  [' + extra + ']' : ''}`);
  if (!cond) { failed++; process.exitCode = 1; }
  return cond;
}
export const failures = () => failed;

export async function launch() {
  return chromium.launch({
    args: ['--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
  });
}

/**
 * Runs in the page before the app. Headless Chrome on the test machine never
 * answers a real getUserMedia, so capture is replaced by canvases: a red
 * "front" camera and a blue "back" one, which also lets the far side tell by
 * colour which camera it is being sent. Sockets are wrapped so a test can kill
 * one, or turn it into a ghost the server still believes in.
 */
function pageSetup(opts) {
  const CAMS = {
    front: { deviceId: 'cam-front', label: 'Front Camera', facingMode: opts.desktop ? undefined : 'user', color: [220, 30, 30], w: 640, h: 480 },
    back: { deviceId: 'cam-back', label: opts.desktop ? 'USB Webcam' : 'Back Camera', facingMode: opts.desktop ? undefined : 'environment', color: [30, 30, 220], w: 640, h: 360 },
  };
  const available = opts.cameras >= 2 ? ['front', 'back'] : ['front'];
  const t = (window.__t = { gum: [], liveVideo: 0, failNextCamera: false, osc: 0, sockets: [], wsIn: [], wsOut: [] });

  const err = (name, message) => new DOMException(message, name);

  function pickCamera(video) {
    if (video === true || video === undefined || video === null) return 'front';
    const facing = video.facingMode;
    const dev = video.deviceId;
    const exactFacing = typeof facing === 'object' && facing ? facing.exact : undefined;
    const idealFacing = typeof facing === 'string' ? facing : (typeof facing === 'object' && facing ? facing.ideal : undefined);
    const exactDev = typeof dev === 'object' && dev ? dev.exact : undefined;
    if (exactDev) {
      const k = available.find((c) => CAMS[c].deviceId === exactDev);
      if (!k) throw err('OverconstrainedError', 'deviceId');
      return k;
    }
    if (exactFacing) {
      const k = available.find((c) => CAMS[c].facingMode === exactFacing);
      if (!k) throw err('OverconstrainedError', 'facingMode');
      return k;
    }
    if (idealFacing) return available.find((c) => CAMS[c].facingMode === idealFacing) ?? 'front';
    return 'front';
  }

  function cameraTrack(key) {
    const cam = CAMS[key];
    const c = document.createElement('canvas');
    c.width = cam.w; c.height = cam.h;
    const g = c.getContext('2d');
    let n = 0;
    const timer = setInterval(() => {
      g.fillStyle = `rgb(${cam.color.join(',')})`;
      g.fillRect(0, 0, cam.w, cam.h);
      // Something that moves, so the encoder keeps producing frames.
      g.fillStyle = '#fff';
      g.fillRect((n++ * 7) % cam.w, cam.h - 30, 30, 30);
    }, 66);
    const track = c.captureStream(15).getVideoTracks()[0];
    track.getSettings = () => ({ deviceId: cam.deviceId, facingMode: cam.facingMode, width: cam.w, height: cam.h });
    t.liveVideo++;
    const stop = track.stop.bind(track);
    let stopped = false;
    track.stop = () => {
      if (!stopped) { stopped = true; t.liveVideo--; clearInterval(timer); }
      stop();
    };
    track.__camera = key;
    return track;
  }

  navigator.mediaDevices.getUserMedia = async (constraints = {}) => {
    t.gum.push(JSON.stringify(constraints));
    const out = new MediaStream();
    if (constraints.video) {
      if (t.failNextCamera) {
        t.failNextCamera = false;
        throw err('NotReadableError', 'Could not start video source');
      }
      const key = pickCamera(constraints.video);
      // A phone cannot run two captures at once.
      if (opts.exclusive && t.liveVideo > 0) throw err('NotReadableError', 'camera busy');
      out.addTrack(cameraTrack(key));
    }
    if (constraints.audio) {
      const ac = new AudioContext();
      const o = ac.createOscillator();
      const d = ac.createMediaStreamDestination();
      o.connect(d); o.start();
      out.addTrack(d.stream.getAudioTracks()[0]);
    }
    return out;
  };

  navigator.mediaDevices.enumerateDevices = async () => [
    { kind: 'audioinput', deviceId: 'mic', label: 'Mic', groupId: 'g' },
    ...available.map((k) => ({ kind: 'videoinput', deviceId: CAMS[k].deviceId, label: CAMS[k].label, groupId: 'g' })),
  ];

  navigator.mediaDevices.getDisplayMedia = async () => {
    const c = document.createElement('canvas');
    c.width = 1280; c.height = 720;
    const g = c.getContext('2d');
    let n = 0;
    setInterval(() => {
      g.fillStyle = 'rgb(30,200,30)'; g.fillRect(0, 0, 1280, 720);
      g.fillStyle = '#fff'; g.fillRect((n++ * 9) % 1280, 300, 40, 40);
    }, 66);
    return c.captureStream(15);
  };

  const origOsc = AudioContext.prototype.createOscillator;
  AudioContext.prototype.createOscillator = function () { t.osc++; return origOsc.call(this); };

  const Native = window.WebSocket;
  class Wrapped extends Native {
    constructor(...a) {
      super(...a);
      t.sockets.push(this);
      this.__ghost = false;
      super.addEventListener('message', (e) => {
        try {
          const m = JSON.parse(e.data);
          if (m.type !== 'ping') t.wsIn.push(m.reason ? `${m.type}:${m.reason}` : m.type);
        } catch { /* not ours */ }
      });
    }
    send(data) {
      if (this.__ghost) return; // a dead path: nothing gets out
      try { const m = JSON.parse(data); if (m.type !== 'pong') t.wsOut.push(m.type); } catch { /* not ours */ }
      super.send(data);
    }
    addEventListener(type, fn, o) {
      const self = this;
      const wrapped = (type === 'message' || type === 'close')
        ? function (e) { if (self.__ghost && !e.__forced) return; return fn.call(this, e); }
        : fn;
      super.addEventListener(type, wrapped, o);
    }
  }
  window.WebSocket = Wrapped;
  // The connection died without a close frame: the server keeps the seat (a
  // ghost), nothing more goes either way, and the page finds out and reconnects.
  t.ghostLastSocket = () => {
    const s = t.sockets[t.sockets.length - 1];
    s.__ghost = true;
    const e = new Event('close'); e.__forced = true;
    s.dispatchEvent(e);
  };
  t.closeLastSocket = () => t.sockets[t.sockets.length - 1].close();
}

/**
 * One participant: its own browser context (so its own identity) and page.
 * The browser is Russian unless told otherwise, because the interface follows
 * the browser's language and most of these tests look for Russian text.
 */
export async function newPeer(browser, { name = 'peer', viewport = { width: 1280, height: 800 }, cameras = 1, desktop = false, exclusive = false, context = null, locale = 'ru-RU' } = {}) {
  const ctx = context ?? await browser.newContext({ viewport, locale, permissions: ['camera', 'microphone', 'clipboard-read', 'clipboard-write'] });
  if (!context) await ctx.addInitScript(pageSetup, { cameras, desktop, exclusive });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => console.log(`[${name} pageerror] ${e.message}`));
  return { name, ctx, page };
}

export const open = (peer, room) => peer.page.goto(`${BASE}/${room}`, { waitUntil: 'domcontentloaded' });

/** What the person at this page is looking at. */
export const view = (peer) => peer.page.evaluate(() => {
  const text = document.body.innerText;
  const local = document.querySelector('video.local');
  return {
    title: document.querySelector('.screen h1, .overlay h2')?.textContent ?? '',
    overlay: !!document.querySelector('.overlay'),
    tiles: document.querySelectorAll('.grid .tile, .strip .tile').length,
    lobbyWords: /Впустить|Не пускать|Стучимся|Постучаться|Не впустили|хочет войти/i.test(text),
    switchButton: !!document.querySelector('button.switch-cam'),
    switchDisabled: document.querySelector('button.switch-cam')?.disabled ?? null,
    localMirrored: local ? local.classList.contains('mirror') : null,
    selfTileMirrored: [...document.querySelectorAll('.grid .tile video')].some((v) => v.muted && v.classList.contains('mirror')),
    notice: document.querySelector('.cam-notice')?.textContent ?? '',
    cameraOffTiles: document.querySelectorAll('.tile-off').length,
    wsIn: window.__t.wsIn.slice(),
    osc: window.__t.osc,
    gum: window.__t.gum.slice(),
    liveVideo: window.__t.liveVideo,
  };
});

/**
 * Every remote camera this page receives: is the picture moving, which track
 * carries it, and what colour it is (red = front camera, blue = back).
 */
export async function remoteVideos(peer, { settleMs = 1200 } = {}) {
  const sample = () => peer.page.evaluate(() => [...document.querySelectorAll('.tile video')]
    .filter((v) => !v.muted)
    .map((v) => {
      const track = v.srcObject?.getVideoTracks()[0];
      let color = 'none';
      if (v.videoWidth > 0) {
        const c = document.createElement('canvas'); c.width = 32; c.height = 32;
        const g = c.getContext('2d');
        g.drawImage(v, 0, 0, 32, 32);
        const [r, , b] = g.getImageData(16, 8, 1, 1).data;
        color = r > 120 && b < 100 ? 'red' : b > 120 && r < 100 ? 'blue' : `rgb(${r},?,${b})`;
      }
      return { trackId: track?.id ?? null, state: track?.readyState ?? null, w: v.videoWidth, h: v.videoHeight, time: v.currentTime, color };
    }));
  const a = await sample();
  await sleep(settleMs);
  const b = await sample();
  return b.map((v, i) => ({ ...v, moving: a[i] !== undefined && v.time > a[i].time }));
}

export async function waitFor(fn, { timeout = 20000, every = 250, label = 'condition' } = {}) {
  const until = Date.now() + timeout;
  let last;
  while (Date.now() < until) {
    last = await fn();
    if (last) return last;
    await sleep(every);
  }
  console.log(`  (timed out waiting for ${label})`);
  return null;
}

export const inCall = (peer, tiles) => waitFor(async () => {
  const v = await view(peer);
  if (v.overlay || v.tiles !== tiles) return null;
  const vids = await remoteVideos(peer, { settleMs: 600 });
  return vids.length === tiles && vids.every((x) => x.moving && x.w > 0) ? v : null;
}, { timeout: 30000, label: `${peer.name} in call with ${tiles}` });

/** A participant with no browser: just the signaling, to fill seats cheaply. */
export function wsPeer(room, identity = `ws-${Math.random().toString(36).slice(2)}`) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(WS_URL);
    const seen = [];
    const timer = setTimeout(() => reject(new Error('ws peer: no answer')), 10000);
    ws.addEventListener('message', (e) => {
      const m = JSON.parse(e.data);
      if (m.type === 'ping') { ws.send(JSON.stringify({ type: 'pong' })); return; }
      seen.push(m);
      if (m.type === 'connected') ws.send(JSON.stringify({ type: 'join_call', room, identity }));
      if (m.type === 'call_joined' || m.type === 'room_full') {
        clearTimeout(timer);
        resolve({ ws, seen, joined: m.type === 'call_joined', answer: m, close: () => ws.close() });
      }
    });
    ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('ws peer: socket error')); });
  });
}
