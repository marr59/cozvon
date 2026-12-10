import { useCallback, useEffect, useRef, useState } from 'react';
import { asMediaSource, CameraFacing, CameraSwitchError, STUDIO_CONSTRAINTS, WebRTC } from '../webrtc';
import { connect, disconnect, onMessage, onUnexpectedClose, send, waitFor } from './signaling';

type Phase =
  | 'home'
  | 'connecting'
  | 'waiting'
  | 'in-call'
  | 'peer-away'
  | 'reconnecting'
  | 'peer-ended'
  | 'full'
  | 'replaced'
  | 'error';

/**
 * Who this browser is, across tabs and reloads. The server seats people by
 * socket, so without this a link tapped again from Telegram after a drop
 * arrived as a stranger and sat down next to its own ghost. With a stable id
 * the server recognises the browser and hands it its old seat. localStorage so it survives the tab; sessionStorage only when
 * localStorage is unavailable (some private modes).
 */
const IDENTITY_KEY = 'meet_identity';

function storage(): Storage {
  try {
    localStorage.setItem('meet_probe', '1');
    localStorage.removeItem('meet_probe');
    return localStorage;
  } catch {
    return sessionStorage;
  }
}

function identity(): string {
  const store = storage();
  let id = store.getItem(IDENTITY_KEY);
  if (!id) {
    id = typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16)).join('');
    store.setItem(IDENTITY_KEY, id);
  }
  return id;
}

/**
 * Peak level of a stream, 0..1. Routing a DAW into a browser is the step people
 * get wrong -- wrong device, DAW not playing, output not duplicated -- and a
 * silent stream looks exactly like a working one. A meter turns "did I set this
 * up right?" into something you can see before anyone is listening.
 */
function useLevelMeter(stream: MediaStream | null): number {
  const [level, setLevel] = useState(0);

  useEffect(() => {
    if (!stream || stream.getAudioTracks().length === 0) {
      setLevel(0);
      return;
    }
    const ctx = new AudioContext();
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    const source = ctx.createMediaStreamSource(stream);
    source.connect(analyser);

    const buf = new Float32Array(analyser.fftSize);
    let decayed = 0;
    const timer = window.setInterval(() => {
      analyser.getFloatTimeDomainData(buf);
      let peak = 0;
      for (const v of buf) {
        const a = Math.abs(v);
        if (a > peak) peak = a;
      }
      // Decay slowly so a meter does not flicker on transients.
      decayed = Math.max(peak, decayed * 0.8);
      // Round before storing: a meter is 8px tall, and re-rendering the whole
      // call for a 0.001 change costs far more than the precision is worth.
      const next = Math.round(decayed * 100) / 100;
      setLevel((prev) => (prev === next ? prev : next));
    }, 100);

    return () => {
      window.clearInterval(timer);
      source.disconnect();
      void ctx.close();
    };
  }, [stream]);

  return level;
}

/** Room name comes from the URL path, so a personal link is just an address. */
function roomFromUrl(): string {
  return decodeURIComponent(window.location.pathname.replace(/^\/+|\/+$/g, '')).toLowerCase();
}

function randomRoom(): string {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  return Array.from({ length: 6 }, () => alphabet[Math.floor(Math.random() * alphabet.length)]).join('');
}

/**
 * Silence thresholds for the studio feed. A mix sits well below full scale
 * (pre-limiter material around -30 dBFS is normal) and has real pauses in it,
 * so the warning has to be both quieter and slower than a naive check: the
 * first version fired on every gap between phrases and told one caller that the other side
 * heard nothing while they were listening fine.
 */
const SILENCE_LEVEL = 0.003; // ≈ -50 dBFS peak
const SILENCE_GRACE_MS = 6000;

const FIRST_RETRY_MS = 500;
const MAX_RETRY_MS = 10_000;

/**
 * How long to hold the room for someone whose connection dropped. Their client
 * reconnects by itself within seconds once the network is back, so the person
 * still here should simply stay put -- but not forever: a tab left waiting in
 * an empty room would put its camera and mic in front of whoever opens the
 * link next.
 */
const PEER_RETURN_GRACE_MS = 90_000;

/**
 * A reconnect can find the room full for a moment (our own previous socket
 * not yet reaped). Past this many tries it is not a moment: the seat is gone.
 */
const MAX_FULL_RETRIES = 6;

/** The small own-preview window sits in one of the four corners, never mid-screen. */
type CornerPos = 'tl' | 'tr' | 'bl' | 'br';
const CORNER_KEY = 'meet_corner_pos';
const CORNER_GAP = 16;
function loadCornerPos(): CornerPos {
  try {
    const v = localStorage.getItem(CORNER_KEY);
    if (v === 'tl' || v === 'tr' || v === 'bl' || v === 'br') return v;
  } catch { /* storage blocked: default */ }
  return 'br';
}

/**
 * A short two-note bell for "someone came in". Nobody is asked before a person
 * joins, so this is how the people already in the room find out -- most of all
 * the one who sent the link and went to another tab to wait. Browsers keep
 * audio silent until the page has had a tap or a key press, so the context is
 * created and resumed on the first gesture anywhere on the page (see the
 * unlock effect).
 */
let audioCtx: AudioContext | null = null;
function ensureAudio(): AudioContext | null {
  try {
    const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return null;
    if (!audioCtx) audioCtx = new Ctor();
    if (audioCtx.state === 'suspended') void audioCtx.resume();
    return audioCtx;
  } catch {
    return null;
  }
}
function playJoinChime() {
  const ctx = ensureAudio();
  if (!ctx || ctx.state !== 'running') return;
  const t0 = ctx.currentTime + 0.02;
  for (const [freq, delay] of [[880, 0], [1318.5, 0.22]] as const) {
    for (const [mult, peak, type] of [[1, 0.26, 'sine'], [2, 0.07, 'triangle']] as const) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = type;
      osc.frequency.value = freq * mult;
      const t = t0 + delay;
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.exponentialRampToValueAtTime(peak, t + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.9);
      osc.connect(gain).connect(ctx.destination);
      osc.start(t);
      osc.stop(t + 1);
    }
  }
}

/**
 * One participant's video. The stream object is owned by WebRTC and mutates as
 * tracks arrive, so the tile attaches it on every render rather than copying.
 */
function PeerTile({ peerId, rtc, speaking, small, cameraOff, stream, mirrored, muted, onClick }: {
  peerId: string;
  rtc: WebRTC | null;
  speaking: boolean;
  small?: boolean;
  cameraOff?: boolean;
  /** Own camera in a tile: the stream comes from the app, not from a peer. */
  stream?: MediaStream | null;
  mirrored?: boolean;
  muted?: boolean;
  onClick?: () => void;
}) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const next = stream ?? rtc?.peerStream(peerId);
    // Only when it actually changed: assigning srcObject restarts decoding,
    // and this component re-renders whenever anything in the call does.
    if (ref.current && next && ref.current.srcObject !== next) {
      ref.current.srcObject = next;
    }
  });
  return (
    <div
      className={`tile${small ? ' small' : ''}${speaking ? ' speaking' : ''}${onClick ? ' clickable' : ''}`}
      onClick={onClick}
      title={onClick ? 'Поменять местами' : undefined}
    >
      {/* The element stays mounted with the camera off -- the voice comes out
          of it, and the cover is drawn on top rather than in its place. */}
      <video ref={ref} autoPlay playsInline muted={muted} className={mirrored ? 'mirror' : undefined} />
      {cameraOff && (
        <div className="tile-off">
          <span className="tile-off-icon">🎥</span>
          <span>Камера выключена</span>
        </div>
      )}
      {speaking && <span className="tile-badge">🎧 играет</span>}
    </div>
  );
}

export default function App() {
  const [room] = useState(roomFromUrl);
  const [phase, setPhase] = useState<Phase>(room ? 'connecting' : 'home');
  const [error, setError] = useState('');
  const [micOn, setMicOn] = useState(true);
  const [camOn, setCamOn] = useState(true);
  const [copied, setCopied] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [maxPeers, setMaxPeers] = useState(0);
  /** 'left' = they hung up; 'gone' = their connection dropped and never came back. */
  const [endedWhy, setEndedWhy] = useState<'left' | 'gone'>('left');
  const [cameraCount, setCameraCount] = useState(0);
  const [facing, setFacing] = useState<CameraFacing>('user');
  const [switching, setSwitching] = useState(false);
  const [camNotice, setCamNotice] = useState('');
  /** Bumped whenever the local stream object is replaced, so previews re-attach. */
  const [streamVersion, setStreamVersion] = useState(0);
  const [remoteScreen, setRemoteScreen] = useState(false);
  const [shareError, setShareError] = useState('');
  const [studioOn, setStudioOn] = useState(false);
  const [studioPanel, setStudioPanel] = useState(false);
  const [inputs, setInputs] = useState<MediaDeviceInfo[]>([]);
  const [studioDevice, setStudioDevice] = useState('');
  const [remoteMusic, setRemoteMusic] = useState(false);
  const [peers, setPeers] = useState<string[]>([]);
  const [screenPeer, setScreenPeer] = useState<string | null>(null);
  const [floor, setFloor] = useState<string | null>(null);
  const [selfId, setSelfId] = useState<string | null>(null);
  const [camerasOff, setCamerasOff] = useState<string[]>([]);
  const [floorBusy, setFloorBusy] = useState(false);
  const [musicVolume, setMusicVolume] = useState(1);
  const [previewStream, setPreviewStream] = useState<MediaStream | null>(null);
  const [portrait, setPortrait] = useState(() => window.innerHeight > window.innerWidth);
  const [liveStudioStream, setLiveStudioStream] = useState<MediaStream | null>(null);
  /**
   * Who sits in the small corner window. null = me, the usual way round. A
   * peerId = we swapped: that person is in the corner and my own camera takes
   * their place in the grid, for a close look at myself. Tap either window to
   * swap back.
   */
  const [cornerPeer, setCornerPeer] = useState<string | null>(null);
  const [cornerPos, setCornerPos] = useState<CornerPos>(loadCornerPos);

  const stageRef = useRef<HTMLDivElement>(null);
  const cornerRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ id: number; sx: number; sy: number; ox: number; oy: number; moved: boolean } | null>(null);
  const suppressClickRef = useRef(false);
  const rtcRef = useRef<WebRTC | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const localRef = useRef<HTMLVideoElement>(null);
  const remoteRef = useRef<HTMLVideoElement>(null);
  const remoteScreenRef = useRef<HTMLVideoElement>(null);
  const screenPreviewRef = useRef<HTMLVideoElement>(null);
  const musicRef = useRef<HTMLAudioElement>(null);

  const selfIdRef = useRef<string | null>(null);
  const camOnRef = useRef(true);
  const attemptsRef = useRef(0);
  const retryTimerRef = useRef<number | null>(null);
  const leavingRef = useRef(false);
  const fullRetriesRef = useRef(0);
  const awayTimerRef = useRef<number | null>(null);
  /** Until when a peer_joined is someone coming back rather than someone new. */
  const returnExpectedUntilRef = useRef(0);
  const switchJobRef = useRef<Promise<void> | null>(null);
  const camNoticeTimerRef = useRef<number | null>(null);

  /** How many cameras the device has -- the switch button only makes sense with two. */
  const refreshCameras = useCallback(async () => {
    try {
      const all = await navigator.mediaDevices.enumerateDevices();
      setCameraCount(all.filter((d) => d.kind === 'videoinput').length);
    } catch {
      setCameraCount(0);
    }
  }, []);

  const clearAwayTimer = useCallback(() => {
    if (awayTimerRef.current !== null) window.clearTimeout(awayTimerRef.current);
    awayTimerRef.current = null;
  }, []);

  /**
   * The call is over for this tab: leave the room on purpose, so a later join
   * on the same link cannot silently put our audio/video in front of a
   * stranger while this tab sits forgotten. The local media stream is kept
   * alive (not stopped) so the "rejoin" button reloads without asking for the
   * camera and mic a second time.
   */
  const endCall = useCallback((why: 'left' | 'gone') => {
    leavingRef.current = true;
    if (retryTimerRef.current !== null) window.clearTimeout(retryTimerRef.current);
    retryTimerRef.current = null;
    if (awayTimerRef.current !== null) window.clearTimeout(awayTimerRef.current);
    awayTimerRef.current = null;
    disconnect();
    setEndedWhy(why);
    setPhase('peer-ended');
  }, []);

  /**
   * Open a socket and claim the room. Every reconnect is a brand new peerId
   * server-side, so the SFU wiring is rebuilt from scratch -- but the camera
   * stream is acquired once and kept, so a blip costs a second of video rather
   * than a fresh permission prompt.
   */
  const openSession = useCallback(async () => {
    if (leavingRef.current) return;

    const rtc = rtcRef.current;
    if (!rtc) return;
    rtc.resetTransports();

    // A camera switch in flight has the old track stopped and the new one not
    // yet in place; judging the stream now would read that as a dead camera.
    if (switchJobRef.current) await switchJobRef.current;
    if (leavingRef.current) return;

    // A long call can outlive its capture: sleeping the laptop, unplugging a
    // webcam or an OS-level camera reset leaves the tracks "ended", and
    // producing from a dead track throws. Re-acquire only when that happened,
    // so the usual reconnect stays silent.
    const stream = streamRef.current;
    if (!stream || stream.getTracks().some((t) => t.readyState === 'ended')) {
      try {
        stream?.getTracks().forEach((t) => t.stop());
        const fresh = await navigator.mediaDevices.getUserMedia({ audio: true, video: true });
        streamRef.current = fresh;
        rtc.setLocalStream(fresh);
        setFacing(rtc.cameraFacing());
        setStreamVersion((v) => v + 1);
        if (localRef.current) localRef.current.srcObject = fresh;
      } catch {
        setError('Камера или микрофон пропали. Обнови страницу и разреши доступ.');
        setPhase('error');
        return;
      }
    }

    connect();
    await waitFor('connected');
    if (leavingRef.current) return;
    send({ type: 'join_call', room, identity: identity() });
  }, [room]);

  const scheduleReconnect = useCallback(() => {
    if (leavingRef.current || retryTimerRef.current !== null) return;

    setPhase('reconnecting');
    const attempt = ++attemptsRef.current;
    const delay = Math.min(FIRST_RETRY_MS * 2 ** (attempt - 1), MAX_RETRY_MS);

    retryTimerRef.current = window.setTimeout(() => {
      retryTimerRef.current = null;
      void openSession();
    }, delay);
  }, [openSession]);

  const start = useCallback(async () => {
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: true });
    } catch {
      setError('Нет доступа к камере или микрофону. Разреши доступ в браузере и обнови страницу.');
      setPhase('error');
      return;
    }
    streamRef.current = stream;

    const rtc = new WebRTC({ send, waitFor });
    rtc.setLocalStream(stream);
    rtcRef.current = rtc;
    setFacing(rtc.cameraFacing());
    if (localRef.current) localRef.current.srcObject = stream;
    // Permission is granted now, so the device list is complete.
    void refreshCameras();

    rtc.onRemoteChange(() => setPeers(rtc.remotePeers()));

    rtc.onRemoteScreenChange(() => {
      const who = rtc.screenPeer();
      setScreenPeer(who);
      setRemoteScreen(who !== null);
      setPeers(rtc.remotePeers());
      // The element only exists while a screen is up, so attach after render.
      requestAnimationFrame(() => {
        const st = who ? rtc.peerScreenStream(who) : undefined;
        if (remoteScreenRef.current && st) remoteScreenRef.current.srcObject = st;
      });
    });

    rtc.onRemoteMusicChange(() => {
      const who = rtc.musicPeers()[0] ?? null;
      setRemoteMusic(who !== null);
      requestAnimationFrame(() => {
        const st = who ? rtc.peerMusicStream(who) : undefined;
        if (musicRef.current) musicRef.current.srcObject = st ?? null;
      });
    });

    // A reconnect re-opens the studio capture; point the meter at the new one.
    rtc.onStudioStreamChange((studio) => setLiveStudioStream(studio));

    // Sharing can also end from the browser's own "Stop sharing" bar.
    rtc.onScreenShareEnded(() => setSharing(false));

    onMessage(async (msg) => {
      const current = rtcRef.current;
      if (!current || leavingRef.current) return;

      switch (msg.type) {
        case 'floor_changed':
          setFloor(msg.peerId ?? null);
          setFloorBusy(false);
          // Someone else took the turn: stop sending our own mix.
          if (msg.peerId !== selfIdRef.current && current.isSendingStudio()) {
            current.stopStudioAudio();
            setLiveStudioStream(null);
            setStudioOn(false);
          }
          break;
        case 'floor_busy':
          setFloorBusy(true);
          setTimeout(() => setFloorBusy(false), 4000);
          break;
        case 'call_joined':
          attemptsRef.current = 0;
          fullRetriesRef.current = 0;
          clearAwayTimer();
          setCamerasOff(Array.isArray(msg.camerasOff) ? msg.camerasOff : []);
          setSelfId(msg.peerId ?? null);
          selfIdRef.current = msg.peerId ?? null;
          setFloor(msg.floor ?? null);
          // A reconnect is a new peerId, so the room has forgotten that this
          // camera is off. Say it again, or everyone sees a black tile.
          if (!camOnRef.current) send({ type: 'camera_state', on: false });
          // Produce right away; whoever is already here will get new_producer.
          await current.startProducing();
          setPhase(msg.peers.length > 0 ? 'in-call' : 'waiting');
          break;
        case 'peer_joined':
          clearAwayTimer();
          // Someone new gets a bell; someone whose connection blinked and who
          // is simply back does not, or a flaky network would ring all evening.
          if (Date.now() >= returnExpectedUntilRef.current) playJoinChime();
          returnExpectedUntilRef.current = 0;
          setPhase('in-call');
          break;
        case 'new_producer':
          await current.consume(msg.producerPeerId, msg.kind, asMediaSource(msg.source));
          setPhase('in-call');
          break;
        case 'producer_closed':
          current.closeRemoteStream(msg.producerPeerId, msg.kind, asMediaSource(msg.source));
          break;
        case 'peer_camera':
          setCamerasOff((prev) => {
            const without = prev.filter((id) => id !== msg.peerId);
            return msg.on ? without : [...without, msg.peerId];
          });
          break;
        case 'peer_left': {
          setCamerasOff((prev) => prev.filter((id) => id !== msg.peerId));
          current.removePeer(msg.peerId);
          setPeers(current.remotePeers());
          // 'left' = pressed hang up. 'lost' = the socket died, 'replaced' =
          // the same browser arrived on a new socket: both mean "coming back".
          const comingBack = msg.reason === 'lost' || msg.reason === 'replaced';
          if (comingBack) returnExpectedUntilRef.current = Date.now() + PEER_RETURN_GRACE_MS;
          if (current.remotePeers().length > 0) {
            setPhase('in-call');
          } else if (comingBack) {
            // Stay in the room and keep the seat warm: their client rejoins by
            // itself and the call picks up where it was, no one presses anything.
            setPhase('peer-away');
            clearAwayTimer();
            awayTimerRef.current = window.setTimeout(() => {
              awayTimerRef.current = null;
              endCall('gone');
            }, PEER_RETURN_GRACE_MS);
          } else {
            endCall('left');
          }
          break;
        }
        case 'room_full':
          if (typeof msg.maxPeers === 'number') setMaxPeers(msg.maxPeers);
          // On a reconnect the server may not have reaped our previous socket
          // yet, so our own stale peer is holding the seat. Wait it out
          // instead of telling the user the room is taken -- but only so long:
          // if it stays full, someone else has the seat now.
          if (attemptsRef.current > 0 && ++fullRetriesRef.current <= MAX_FULL_RETRIES) {
            disconnect();
            scheduleReconnect();
          } else {
            leavingRef.current = true;
            if (retryTimerRef.current !== null) window.clearTimeout(retryTimerRef.current);
            retryTimerRef.current = null;
            disconnect();
            setPhase('full');
          }
          break;
        case 'call_error':
          setError(msg.message ?? 'Ошибка комнаты');
          setPhase('error');
          break;
        case 'replaced':
          // This browser opened the room again somewhere else and that window
          // took the seat. Go quiet here for good: no reconnect, no camera.
          leavingRef.current = true;
          if (retryTimerRef.current !== null) window.clearTimeout(retryTimerRef.current);
          retryTimerRef.current = null;
          clearAwayTimer();
          current.cleanup();
          streamRef.current?.getTracks().forEach((t) => t.stop());
          disconnect();
          setPhase('replaced');
          break;
      }
    });

    // The socket rides TCP/443 through nginx, the media rides UDP to the worker
    // ports -- so the media can die while the socket keeps answering
    // heartbeats, and nothing would ever trigger a rebuild. Drop the socket on
    // purpose: the server frees this peer at once and the rejoin path that
    // already handles WS drops takes it from there.
    rtc.onMediaFailure(() => {
      if (leavingRef.current) return;
      disconnect();
      scheduleReconnect();
    });

    onUnexpectedClose(() => scheduleReconnect());

    await openSession();
  }, [openSession, scheduleReconnect, refreshCameras, clearAwayTimer, endCall]);

  useEffect(() => {
    if (room) void start();

    // A reconnect timer can be sitting on a long backoff when the network comes
    // back or the tab wakes up; both are a cue to stop waiting and try now.
    const hurry = () => {
      if (leavingRef.current || retryTimerRef.current === null) return;
      window.clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
      void openSession();
    };
    const onVisible = () => { if (document.visibilityState === 'visible') hurry(); };
    window.addEventListener('online', hurry);
    document.addEventListener('visibilitychange', onVisible);
    // Plugging a webcam in or out changes whether there is anything to switch to.
    const onDevices = () => void refreshCameras();
    navigator.mediaDevices?.addEventListener?.('devicechange', onDevices);

    return () => {
      leavingRef.current = true;
      window.removeEventListener('online', hurry);
      document.removeEventListener('visibilitychange', onVisible);
      navigator.mediaDevices?.removeEventListener?.('devicechange', onDevices);
      if (retryTimerRef.current !== null) window.clearTimeout(retryTimerRef.current);
      if (awayTimerRef.current !== null) window.clearTimeout(awayTimerRef.current);
      if (camNoticeTimerRef.current !== null) window.clearTimeout(camNoticeTimerRef.current);
      rtcRef.current?.cleanup();
      disconnect();
    };
    // Join once for the room in the URL; later joins go through navigation.
  }, []);

  const stopPreview = useCallback(() => {
    setPreviewStream((prev) => {
      prev?.getTracks().forEach((t) => t.stop());
      return null;
    });
  }, []);

  /** Listen to the chosen input locally so the meter can prove it is alive. */
  const startPreview = useCallback(async (deviceId: string) => {
    stopPreview();
    if (!deviceId) return;
    try {
      const audio: MediaTrackConstraints = { ...STUDIO_CONSTRAINTS, deviceId: { exact: deviceId } };
      setPreviewStream(await navigator.mediaDevices.getUserMedia({ audio, video: false }));
    } catch {
      setShareError('Этот вход не открылся. Выбери другой.');
    }
  }, [stopPreview]);

  const previewLevel = useLevelMeter(previewStream);
  const liveLevel = useLevelMeter(liveStudioStream);
  const [silentTooLong, setSilentTooLong] = useState(false);

  // Only complain once the feed has been quiet continuously -- a pause in the
  // music is not a broken route.
  useEffect(() => {
    if (!studioOn) {
      setSilentTooLong(false);
      return;
    }
    if (liveLevel > SILENCE_LEVEL) {
      setSilentTooLong(false);
      return;
    }
    const t = window.setTimeout(() => setSilentTooLong(true), SILENCE_GRACE_MS);
    return () => window.clearTimeout(t);
  }, [studioOn, liveLevel]);

  // Must stay with the other hooks: the phase screens below return early, and a
  // hook after them changes the hook count between renders.
  useEffect(() => {
    if (musicRef.current) musicRef.current.volume = musicVolume;
  }, [musicVolume, remoteMusic]);

  /**
   * Own preview, re-attached whenever the element or the stream may have
   * changed: a phase screen that returns early destroys the element, a swap
   * with the corner unmounts it, and a camera switch replaces the stream
   * object. Attaching once at startup left a black square of oneself.
   */
  useEffect(() => {
    const el = localRef.current;
    const stream = streamRef.current;
    if (el && stream && el.srcObject !== stream) el.srcObject = stream;
  }, [phase, cornerPeer, streamVersion]);

  // Unlock audio on the first tap or key press anywhere, so the join bell can play later.
  useEffect(() => {
    const unlock = () => { ensureAudio(); };
    window.addEventListener('pointerdown', unlock);
    window.addEventListener('keydown', unlock);
    return () => {
      window.removeEventListener('pointerdown', unlock);
      window.removeEventListener('keydown', unlock);
    };
  }, []);

  // The person in the corner left: the corner is mine again.
  useEffect(() => {
    if (cornerPeer !== null && !peers.includes(cornerPeer)) setCornerPeer(null);
  }, [peers, cornerPeer]);

  useEffect(() => {
    if (!studioPanel) stopPreview();
  }, [studioPanel, stopPreview]);

  // A phone held upright has no room for side-by-side faces: two tiles 186px
  // wide and 600 tall is how one user's screen ended up half black. Stack them
  // instead, and let the grid share the height evenly.
  useEffect(() => {
    const onResize = () => setPortrait(window.innerHeight > window.innerWidth);
    window.addEventListener('resize', onResize);
    window.addEventListener('orientationchange', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      window.removeEventListener('orientationchange', onResize);
    };
  }, []);

  const createRoom = () => {
    window.location.pathname = `/${randomRoom()}`;
  };

  const hangUp = () => {
    leavingRef.current = true;
    if (retryTimerRef.current !== null) window.clearTimeout(retryTimerRef.current);
    rtcRef.current?.cleanup();
    send({ type: 'leave_call' });
    disconnect();
    window.location.pathname = '/';
  };

  const toggleMic = () => {
    const next = !micOn;
    rtcRef.current?.setAudioEnabled(next);
    setMicOn(next);
  };

  const toggleCam = () => {
    const next = !camOn;
    rtcRef.current?.setVideoEnabled(next);
    camOnRef.current = next;
    setCamOn(next);
    // Turning the camera off does not stop the video -- the far side would see
    // black frames and no reason for them. Tell the room.
    send({ type: 'camera_state', on: next });
  };

  const showCamNotice = (text: string) => {
    setCamNotice(text);
    if (camNoticeTimerRef.current !== null) window.clearTimeout(camNoticeTimerRef.current);
    camNoticeTimerRef.current = window.setTimeout(() => {
      camNoticeTimerRef.current = null;
      setCamNotice('');
    }, 5000);
  };

  /**
   * Front camera <-> back camera, without leaving the call. Whatever happens
   * here the call itself is not touched: on any failure the previous camera
   * is put back and the person is told in one line.
   */
  const switchCamera = () => {
    const rtc = rtcRef.current;
    if (!rtc || switchJobRef.current) return;
    setCamNotice('');
    setSwitching(true);
    switchJobRef.current = (async () => {
      try {
        streamRef.current = await rtc.switchCamera();
      } catch (e) {
        // The previous camera was reopened as a new track: follow it.
        streamRef.current = rtc.getLocalStream() ?? streamRef.current;
        const code = e instanceof CameraSwitchError ? e.code : 'failed';
        showCamNotice(
          code === 'no-second-camera' ? 'Вторая камера не найдена'
          : code === 'lost' ? 'Камера не открылась. Обнови страницу, чтобы вернуть видео.'
          : 'Не получилось переключить камеру — осталась прежняя',
        );
      } finally {
        setFacing(rtc.cameraFacing());
        setStreamVersion((v) => v + 1);
        setSwitching(false);
        switchJobRef.current = null;
        void refreshCameras();
      }
    })();
  };

  const canShareScreen = typeof navigator.mediaDevices?.getDisplayMedia === 'function';

  const toggleShare = async () => {
    const rtc = rtcRef.current;
    if (!rtc) return;
    setShareError('');

    if (sharing) {
      rtc.stopScreenShare();
      setSharing(false);
      return;
    }
    try {
      const stream = await rtc.startScreenShare();
      setSharing(true);
      requestAnimationFrame(() => {
        if (screenPreviewRef.current) screenPreviewRef.current.srcObject = stream;
      });
    } catch (e) {
      // Cancelling the picker is a NotAllowedError -- not worth a message.
      if ((e as Error)?.name !== 'NotAllowedError') {
        setShareError('Не получилось начать показ экрана.');
      }
      setSharing(false);
    }
  };

  /**
   * Device labels are only exposed once mic permission is granted, which it is
   * by the time a call is up -- so the list shows "BlackHole 2ch" rather than a
   * row of opaque ids.
   */
  const openStudioPanel = async () => {
    setShareError('');
    const all = await navigator.mediaDevices.enumerateDevices();
    const audioIn = all.filter((d) => d.kind === 'audioinput');
    setInputs(audioIn);
    // Virtual devices are what a DAW feed comes through; preselect one.
    const likely = audioIn.find((d) => /blackhole|source-nexus|loopback|aggregate|soundgrid/i.test(d.label));
    const pick = studioDevice || likely?.deviceId || audioIn[0]?.deviceId || '';
    setStudioDevice(pick);
    setStudioPanel(true);
    void startPreview(pick);
  };

  const toggleStudio = async () => {
    const rtc = rtcRef.current;
    if (!rtc) return;
    setShareError('');

    if (studioOn) {
      rtc.stopStudioAudio();
      send({ type: 'release_floor' });
      setLiveStudioStream(null);
      setStudioOn(false);
      return;
    }

    // Claim the turn before opening the feed, so two people cannot both play.
    if (floor && floor !== selfIdRef.current) {
      setFloorBusy(true);
      setTimeout(() => setFloorBusy(false), 4000);
      return;
    }
    send({ type: 'take_floor' });
    try {
      stopPreview();
      const live = await rtc.startStudioAudio(studioDevice || null);
      setLiveStudioStream(live);
      setStudioOn(true);
      setStudioPanel(false);
    } catch {
      setShareError('Не получилось открыть этот аудиовход. Проверь, что DAW отдаёт звук в выбранное устройство.');
      setStudioOn(false);
    }
  };

  /**
   * The link goes out with the two rules that matter, because the link alone
   * gets tapped inside Telegram's own browser (which drops the call the moment
   * the person goes back to the chat) and then re-tapped after every drop.
   */
  const copyLink = async () => {
    await navigator.clipboard.writeText(
      `Го созвон!\n\n` +
      `Я жду тебя в комнате:\n${window.location.href}\n\n` +
      `⚠️ Важно: не открывай ссылку внутри Telegram.\n` +
      `Скопируй её и вставь в любой браузер.\n\n` +
      `Если связь прервётся — просто останься на странице, она восстановится сама.`,
    );
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  if (phase === 'home') {
    return (
      <div className="screen">
        <h1>Созвон</h1>
        <p className="muted">Создай комнату и отправь ссылку — собеседник просто откроет её в браузере.</p>
        <button className="primary" onClick={createRoom}>Создать комнату</button>
      </div>
    );
  }

  if (phase === 'peer-ended') {
    return (
      <div className="screen">
        <h1>{endedWhy === 'gone' ? 'Собеседник не вернулся' : 'Собеседник завершил звонок'}</h1>
        <p className="muted">
          {endedWhy === 'gone'
            ? 'У него пропала связь, и он не переподключился. Если хочешь подождать в комнате — нажми «Войти снова».'
            : 'Звонок окончен. Если хочешь продолжить — нажми «Войти снова».'}
        </p>
        <button className="primary" onClick={() => window.location.reload()}>Войти снова</button>
      </div>
    );
  }

  if (phase === 'replaced') {
    return (
      <div className="screen">
        <h1>Звонок открыт в другом окне</h1>
        <p className="muted">
          Ты открыл эту же комнату ещё раз, и звонок продолжается там. Эту вкладку можно закрыть.
        </p>
        <button className="primary" onClick={() => window.location.reload()}>Вернуть звонок сюда</button>
      </div>
    );
  }

  if (phase === 'full') {
    return (
      <div className="screen">
        <h1>Комната заполнена</h1>
        <p className="muted">
          В комнате «{room}» заняты все места{maxPeers > 0 ? ` (максимум ${maxPeers})` : ''}.
          Зайди, когда кто-нибудь выйдет.
        </p>
        <button className="primary" onClick={() => window.location.reload()}>Попробовать снова</button>
        <button onClick={() => (window.location.pathname = '/')}>На главную</button>
      </div>
    );
  }

  if (phase === 'error') {
    return (
      <div className="screen">
        <h1>Не получилось</h1>
        <p className="muted">{error}</p>
        <button className="primary" onClick={() => (window.location.pathname = '/')}>На главную</button>
      </div>
    );
  }

  const overlayTitle =
    phase === 'connecting' ? 'Подключаюсь…'
    : phase === 'reconnecting' ? 'Связь прервалась — переподключаюсь…'
    : phase === 'peer-away' ? 'У собеседника прервалась связь'
    : 'Ждём собеседника';
  const overlayHint =
    phase === 'reconnecting' ? 'Страницу обновлять не нужно, вернёмся сами'
    : phase === 'peer-away' ? 'Оставайся на странице — он вернётся сам, как только связь восстановится'
    : `Комната «${room}»`;
  // Own picture is a mirror only for the front camera: with the back one a
  // mirrored preview pans the wrong way and shows text backwards.
  const mirrorSelf = facing !== 'environment';
  const sessionBusy = phase === 'connecting' || phase === 'reconnecting';

  // Whatever is being shared takes the big frame; faces move to a strip.
  const screenOnStage = remoteScreen || sharing;
  const floorHeldByOther = floor !== null && floor !== selfId;
  const tiles = peers.length;
  // Square-ish on a wide screen; taller than wide on a phone, where columns
  // turn faces into slivers.
  const columns = portrait
    ? (tiles <= 2 ? 1 : 2)
    : (tiles <= 1 ? 1 : tiles <= 4 ? 2 : 3);

  // Dragging the small window: it follows the pointer, and on release glides to
  // the nearest of the four corners. A tap that did not move still swaps views.
  function onCornerDown(e: React.PointerEvent<HTMLDivElement>) {
    if (e.button !== 0) return;
    const el = cornerRef.current;
    const stage = stageRef.current;
    if (!el || !stage) return;
    suppressClickRef.current = false;
    const r = el.getBoundingClientRect();
    const s = stage.getBoundingClientRect();
    dragRef.current = { id: e.pointerId, sx: e.clientX, sy: e.clientY, ox: r.left - s.left, oy: r.top - s.top, moved: false };
    el.setPointerCapture(e.pointerId);
  }
  function onCornerMove(e: React.PointerEvent<HTMLDivElement>) {
    const d = dragRef.current;
    const el = cornerRef.current;
    const stage = stageRef.current;
    if (!d || !el || !stage || d.id !== e.pointerId) return;
    const dx = e.clientX - d.sx;
    const dy = e.clientY - d.sy;
    if (!d.moved) {
      if (Math.hypot(dx, dy) < 8) return;
      d.moved = true;
      el.classList.add('dragging');
    }
    const s = stage.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    const x = Math.min(Math.max(d.ox + dx, 0), s.width - r.width);
    const y = Math.min(Math.max(d.oy + dy, 0), s.height - r.height);
    el.style.left = `${x}px`;
    el.style.top = `${y}px`;
    el.style.right = 'auto';
    el.style.bottom = 'auto';
  }
  function onCornerUp(e: React.PointerEvent<HTMLDivElement>) {
    const d = dragRef.current;
    const el = cornerRef.current;
    const stage = stageRef.current;
    if (!d || !el || !stage || d.id !== e.pointerId) return;
    dragRef.current = null;
    try { el.releasePointerCapture(e.pointerId); } catch { /* already released */ }
    if (!d.moved) return;
    suppressClickRef.current = true;
    const s = stage.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    const cx = r.left - s.left + r.width / 2;
    const cy = r.top - s.top + r.height / 2;
    const pos = `${cy < s.height / 2 ? 't' : 'b'}${cx < s.width / 2 ? 'l' : 'r'}` as CornerPos;
    const left = pos[1] === 'l' ? CORNER_GAP : s.width - r.width - CORNER_GAP;
    const top = pos[0] === 't' ? CORNER_GAP : s.height - r.height - CORNER_GAP;
    el.classList.remove('dragging');
    el.style.transition = 'left .18s ease, top .18s ease';
    el.style.left = `${left}px`;
    el.style.top = `${top}px`;
    window.setTimeout(() => {
      el.style.transition = '';
      el.style.left = '';
      el.style.top = '';
      el.style.right = '';
      el.style.bottom = '';
      setCornerPos(pos);
      try { localStorage.setItem(CORNER_KEY, pos); } catch { /* storage blocked */ }
    }, 200);
  }
  function onCornerClick() {
    if (suppressClickRef.current) { suppressClickRef.current = false; return; }
    if (screenOnStage) return;
    if (cornerPeer !== null) setCornerPeer(null);
    else if (peers.length > 0) setCornerPeer(peers[0]);
  }

  return (
    <div className="call">
      <div className="stage" ref={stageRef}>
        {!screenOnStage && (
          <div className="grid" style={{ gridTemplateColumns: `repeat(${columns}, 1fr)` }}>
            {peers.filter((id) => id !== cornerPeer).map((id) => (
              <PeerTile
                key={id}
                peerId={id}
                rtc={rtcRef.current}
                speaking={floor === id}
                cameraOff={camerasOff.includes(id)}
                onClick={() => setCornerPeer(id)}
              />
            ))}
            {cornerPeer !== null && (
              <PeerTile
                key="self"
                peerId="self"
                rtc={null}
                stream={streamRef.current}
                mirrored={mirrorSelf}
                muted
                speaking={false}
                cameraOff={!camOn}
                onClick={() => setCornerPeer(null)}
              />
            )}
          </div>
        )}
        {screenOnStage && (
          <div className="strip">
            {peers.map((id) => (
              <PeerTile key={id} peerId={id} rtc={rtcRef.current} speaking={floor === id} cameraOff={camerasOff.includes(id)} small />
            ))}
          </div>
        )}
        {remoteScreen && <video ref={remoteScreenRef} autoPlay playsInline className="screen" />}
        {sharing && !remoteScreen && (
          <video ref={screenPreviewRef} autoPlay playsInline muted className="screen" />
        )}
        {(sharing || studioOn) && (
          <div className="badge">
            <span>
              {sharing && studioOn ? 'Экран + студийный звук' : sharing ? 'Ты показываешь экран' : 'Студийный звук идёт'}
            </span>
            {studioOn && (
              <span className="meter badge-meter">
                <span className="meter-fill" style={{ width: `${Math.min(100, liveLevel * 140)}%` }} />
              </span>
            )}
          </div>
        )}
        {studioOn && silentTooLong && (
          <div className="warn">Студийный звук включён, но сигнала нет уже несколько секунд</div>
        )}
        {floorBusy && <div className="warn">Сейчас играет другой участник — дождись, пока он закончит</div>}
        {remoteMusic && (
          <div className="music-bar">
            <span>🎧 Студийный звук участника</span>
            <input
              type="range"
              min={0}
              max={1}
              step={0.01}
              value={musicVolume}
              onChange={(e) => setMusicVolume(Number(e.target.value))}
              aria-label="Громкость студийного звука"
            />
          </div>
        )}
        {camNotice && <div className="warn cam-notice" role="status">{camNotice}</div>}
        {phase !== 'in-call' && (
          <div className="overlay">
            <h2>{overlayTitle}</h2>
            <p className="muted">{overlayHint}</p>
            <button onClick={copyLink}>{copied ? 'Ссылка скопирована' : 'Скопировать ссылку'}</button>
          </div>
        )}
        {/* The small window. Upright like a phone on a portrait screen, wider than
            tall on a desktop one. Shows me, or after a swap the person whose
            place I took in the grid. Drag it to any of the four corners; a tap
            swaps the views. */}
        <div
          ref={cornerRef}
          className={`corner ${portrait ? 'corner-portrait' : 'corner-landscape'} corner-${cornerPos}`}
          onPointerDown={onCornerDown}
          onPointerMove={onCornerMove}
          onPointerUp={onCornerUp}
          onPointerCancel={onCornerUp}
          onClick={onCornerClick}
          title={peers.length > 0 ? 'Поменять местами, или перетащи в угол' : 'Перетащи в любой угол'}
        >
          {cornerPeer !== null && !screenOnStage ? (
            <PeerTile
              peerId={cornerPeer}
              rtc={rtcRef.current}
              speaking={floor === cornerPeer}
              cameraOff={camerasOff.includes(cornerPeer)}
            />
          ) : (
            <video ref={localRef} autoPlay playsInline muted className={mirrorSelf ? 'local mirror' : 'local'} />
          )}
        </div>
      </div>

      {/* Remote studio feed: audio only, never muted by the video element. */}
      <audio ref={musicRef} autoPlay />

      {studioPanel && !studioOn && (
        <div className="studio-panel">
          <p className="muted small">
            Выбери вход, в который DAW отдаёт звук. Запусти воспроизведение — полоска ниже
            должна двигаться. Обработка голоса отключена, звук идёт в стерео 256 кбит/с.
          </p>
          <select
            value={studioDevice}
            onChange={(e) => {
              setStudioDevice(e.target.value);
              void startPreview(e.target.value);
            }}
          >
            {inputs.map((d) => (
              <option key={d.deviceId} value={d.deviceId}>
                {d.label || 'Аудиовход'}
              </option>
            ))}
          </select>

          <div className="meter" aria-label="Уровень сигнала">
            <div className="meter-fill" style={{ width: `${Math.min(100, previewLevel * 140)}%` }} />
          </div>
          <p className="muted small">
            {previewLevel > SILENCE_LEVEL
              ? 'Сигнал есть — можно включать.'
              : 'Сигнала нет. Проверь, что DAW играет и её выход идёт в это устройство. Если ты сам перестал слышать звук — выбери в DAW не BlackHole напрямую, а Multi-Output Device.'}
          </p>

          <div className="studio-actions">
            <button className="primary" onClick={toggleStudio}>Включить</button>
            <button onClick={() => setStudioPanel(false)}>Отмена</button>
          </div>
        </div>
      )}

      <div className="controls">
        <button onClick={toggleMic} className={micOn ? '' : 'off'}>
          {micOn ? 'Микрофон вкл' : 'Микрофон выкл'}
        </button>
        <button onClick={toggleCam} className={camOn ? '' : 'off'}>
          {camOn ? 'Камера вкл' : 'Камера выкл'}
        </button>
        {/* Only where there is something to switch to: a phone, or a desktop
            with a second webcam. */}
        {cameraCount > 1 && (
          <button
            onClick={switchCamera}
            className="switch-cam"
            disabled={switching || sessionBusy}
            aria-label="Сменить камеру"
            title={facing === 'environment' ? 'Переключить на фронтальную камеру' : 'Переключить на заднюю камеру'}
          >
            <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
              <path
                fill="currentColor"
                d="M20 5h-3.17l-1.84-2H9.01L7.17 5H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V7c0-1.1-.9-2-2-2zm-8 13c-2.76 0-5-2.24-5-5H5l2.5-2.5L10 13H8c0 2.21 1.79 4 4 4 .58 0 1.13-.13 1.62-.35l.74.74c-.71.37-1.5.61-2.36.61zm4.5-2.5L14 13h2c0-2.21-1.79-4-4-4-.58 0-1.13.13-1.62.35l-.74-.73C10.35 8.24 11.14 8 12 8c2.76 0 5 2.24 5 5h2l-2.5 2.5z"
              />
            </svg>
            <span>{switching ? 'Переключаю…' : 'Сменить камеру'}</span>
          </button>
        )}
        {canShareScreen && (
          <button onClick={toggleShare} className={sharing ? 'off' : ''}>
            {sharing ? 'Остановить показ' : 'Показать экран'}
          </button>
        )}
        <button
          onClick={studioOn ? toggleStudio : openStudioPanel}
          className={studioOn ? 'off' : ''}
          disabled={!studioOn && floorHeldByOther}
          title={floorHeldByOther ? 'Сейчас играет другой участник' : undefined}
        >
          {studioOn ? 'Закончить и передать слово'
            : floorHeldByOther ? 'Играет другой'
            : 'Взять слово (студийный звук)'}
        </button>
        <button onClick={copyLink}>{copied ? 'Скопировано' : 'Ссылка'}</button>
        {/* The one button people look for when they want out. Closing the tab
         * also ends the call, but nobody should have to know that. */}
        <button onClick={hangUp} className="hangup" aria-label="Завершить звонок" title="Завершить звонок">
          <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
            <path
              fill="currentColor"
              d="M12 9c-1.6 0-3.15.25-4.6.72v3.1c0 .39-.23.74-.56.9-.98.49-1.87 1.12-2.66 1.85-.18.18-.43.29-.7.29-.28 0-.53-.11-.71-.29L.29 13.08c-.18-.17-.29-.42-.29-.7 0-.28.11-.53.29-.71C3.34 8.78 7.46 7 12 7s8.66 1.78 11.71 4.67c.18.18.29.43.29.71 0 .28-.11.53-.29.7l-2.48 2.49c-.18.18-.43.29-.71.29-.27 0-.52-.11-.7-.28-.79-.74-1.68-1.37-2.66-1.86-.33-.16-.56-.5-.56-.9V9.72C15.15 9.25 13.6 9 12 9z"
            />
          </svg>
          <span>Завершить</span>
        </button>
      </div>
      {shareError && <p className="muted small">{shareError}</p>}
    </div>
  );
}
