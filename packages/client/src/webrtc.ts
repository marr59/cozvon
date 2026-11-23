import { Device, types } from 'mediasoup-client';

/**
 * Signaling the SFU wiring needs from its host app. Injected rather than
 * imported so one class drives both the battle socket and the plain-call one.
 */
export interface Signaling {
  send(data: object): void;
  waitFor(type: string, predicate?: (m: any) => boolean): Promise<any>;
}

/**
 * A peer sends up to four streams: mic, camera, screen video and (when the
 * browser gives it) screen audio. `kind` cannot tell camera from screen, so
 * every stream is addressed by kind+source. `camera` is the default end to end,
 * which is why the battle -- no screen sharing there -- needs no changes.
 */
export type MediaSource = 'camera' | 'screen' | 'music';

/**
 * Constraints for a studio feed off a DAW (via BlackHole, Source-Nexus,
 * Loopback or an aggregate device). Everything the browser does to make a voice
 * intelligible ruins music: the noise suppressor eats reverb tails, the gain
 * control flattens the dynamics an engineer is listening for, and the echo
 * canceller chews holes in whatever the far side is playing. So all three go
 * off, and the feed goes out in stereo at a real bitrate instead of the ~32kbps
 * mono a mic gets.
 */
export const STUDIO_CONSTRAINTS: MediaTrackConstraints = {
  echoCancellation: false,
  noiseSuppression: false,
  autoGainControl: false,
  channelCount: 2,
  sampleRate: 48000,
};

/** Which way the camera in use points: at the person holding the phone, or away. */
export type CameraFacing = 'user' | 'environment';

/**
 * Why a camera switch did not happen. Either way the call goes on:
 * `no-second-camera` and `failed` leave the previous camera running, `lost`
 * means it could not be reopened either and there is no picture until the
 * next reconnect or reload.
 */
export class CameraSwitchError extends Error {
  constructor(public readonly code: 'no-second-camera' | 'failed' | 'lost') {
    super(`camera switch: ${code}`);
    this.name = 'CameraSwitchError';
  }
}

/** 256kbps stereo Opus -- transparent enough to judge a mix on. */
const STUDIO_BITRATE = 256000;

/**
 * Media-path watchdog. The socket and the media take different routes: WS is
 * TCP over 443 through nginx, the audio and video are UDP straight to the
 * worker ports. A path that dies mid-call therefore leaves a healthy socket
 * answering heartbeats while the picture is frozen -- which is exactly how
 * a real call died on 09.10, with nothing in the client noticing. So watch the
 * transports themselves, by state and by whether bytes still arrive.
 */
const ICE_DISCONNECT_GRACE_MS = 20000; // ICE recovers on its own more often than not -- 6s was too trigger-happy
const INBOUND_POLL_MS = 3000;
// Ten quiet polls (~30s). Long on purpose: tearing the session down is the
// expensive answer, and the cheap failure mode -- declaring a path dead while
// the other side is merely between reconnects -- costs everyone in the room a
// rebuild. Seen live on 09.10: a guest on a flaky VPN reconnected every ~28s,
// and the host's watchdog read the resulting silence as its own path dying and
// tore the host's session down too, which is a feedback loop, not a recovery.
const INBOUND_STARVED_TICKS = 10;

/**
 * Single place that narrows an unknown value to a source. It exists because the
 * inline version of this check was written for camera+screen and silently
 * funnelled `music` into `camera` when the studio feed was added -- the far side
 * got the mix in place of the voice.
 */
export function asMediaSource(raw: unknown): MediaSource {
  if (raw === 'screen') return 'screen';
  if (raw === 'music') return 'music';
  return 'camera';
}

type Transport = types.Transport;
type Producer = types.Producer;
type Consumer = types.Consumer;

/**
 * Wires the client into the server's mediasoup SFU for a two-way audio+video
 * call: produces the local camera+mic over a send transport and consumes the
 * opponent's audio and video over a recv transport.
 *
 * The WS protocol is request/response without correlation ids, so each request
 * awaits the matching response type via socket.waitFor(); produce/consume are
 * disambiguated by `kind` (a peer has both an audio and a video stream), and
 * transport_connected by `direction`.
 */
export class WebRTC {
  private device: Device | null = null;
  private deviceP: Promise<Device> | null = null;
  private sendTransport: Transport | null = null;
  private recvTransport: Transport | null = null;
  private sendTransportP: Promise<Transport> | null = null;
  private recvTransportP: Promise<Transport> | null = null;
  private producers = new Map<string, Producer>(); // `${kind}_${source}` -> producer
  private consumers = new Map<string, Consumer>(); // `${producerPeerId}_${kind}_${source}` -> consumer

  private readonly send: Signaling['send'];
  private readonly waitFor: Signaling['waitFor'];

  constructor(signaling: Signaling) {
    this.send = (d) => signaling.send(d);
    this.waitFor = (t, p) => signaling.waitFor(t, p);
  }

  private localStream: MediaStream | null = null;
  private facing: CameraFacing = 'user';
  private screenStream: MediaStream | null = null;
  private studioStream: MediaStream | null = null;
  private studioDeviceId: string | null = null;
  // One set of streams per remote peer. The battle only ever has one opponent,
  // so getRemoteStream() still answers with "the other side"; the call app asks
  // per peer because it now seats more than two.
  private remoteStreams = new Map<string, MediaStream>();
  private remoteScreenStreams = new Map<string, MediaStream>();
  private remoteMusicStreams = new Map<string, MediaStream>();
  private remoteListeners = new Set<() => void>();
  private remoteScreenListeners = new Set<() => void>();
  private remoteMusicListeners = new Set<() => void>();
  private screenEndedListeners = new Set<() => void>();
  private studioStreamListeners = new Set<(s: MediaStream | null) => void>();
  private mediaFailureListeners = new Set<(reason: string) => void>();
  // One report per wiring generation: send and recv can fail together, and the
  // app must rebuild once, not twice.
  private mediaDead = false;
  private iceGraceTimer: number | null = null;
  private inboundTimer: number | null = null;
  private lastInboundBytes = 0;
  private watchedConsumers = 0;
  private starvedTicks = 0;

  getLocalStream(): MediaStream | null {
    return this.localStream;
  }
  /** Single-opponent accessor kept for the battle. */
  getRemoteStream(): MediaStream {
    const [first] = this.remoteStreams.values();
    return first ?? new MediaStream();
  }

  /** Peers we are currently receiving anything from. */
  remotePeers(): string[] {
    return [...new Set([
      ...this.remoteStreams.keys(),
      ...this.remoteScreenStreams.keys(),
      ...this.remoteMusicStreams.keys(),
    ])];
  }
  peerStream(peerId: string): MediaStream | undefined {
    return this.remoteStreams.get(peerId);
  }

  /** Whoever is sharing a screen right now -- at most one is shown. */
  screenPeer(): string | null {
    for (const [id, st] of this.remoteScreenStreams) {
      if (st.getVideoTracks().length > 0) return id;
    }
    return null;
  }
  peerScreenStream(peerId: string): MediaStream | undefined {
    return this.remoteScreenStreams.get(peerId);
  }
  getScreenStream(): MediaStream | null {
    return this.screenStream;
  }
  hasRemoteScreen(): boolean {
    return this.screenPeer() !== null;
  }
  isSharingScreen(): boolean {
    return this.screenStream !== null;
  }

  /** Studio feeds, kept off the voice streams on purpose. */
  musicPeers(): string[] {
    return [...this.remoteMusicStreams]
      .filter(([, st]) => st.getAudioTracks().length > 0)
      .map(([id]) => id);
  }
  peerMusicStream(peerId: string): MediaStream | undefined {
    return this.remoteMusicStreams.get(peerId);
  }
  hasRemoteMusic(): boolean {
    return this.musicPeers().length > 0;
  }
  isSendingStudio(): boolean {
    return this.studioStream !== null;
  }
  /** Subscribe to remote-track changes so the UI can (re)attach the stream. */
  onRemoteChange(cb: () => void): () => void {
    this.remoteListeners.add(cb);
    return () => this.remoteListeners.delete(cb);
  }
  private notifyRemote() {
    this.remoteListeners.forEach((cb) => cb());
  }

  /** Subscribe to the remote screen appearing or going away. */
  onRemoteScreenChange(cb: () => void): () => void {
    this.remoteScreenListeners.add(cb);
    return () => this.remoteScreenListeners.delete(cb);
  }
  private notifyRemoteScreen() {
    this.remoteScreenListeners.forEach((cb) => cb());
  }

  /** Subscribe to the remote studio feed appearing or going away. */
  onRemoteMusicChange(cb: () => void): () => void {
    this.remoteMusicListeners.add(cb);
    return () => this.remoteMusicListeners.delete(cb);
  }
  private notifyRemoteMusic() {
    this.remoteMusicListeners.forEach((cb) => cb());
  }

  /**
   * Fires when the studio capture is replaced -- a reconnect re-opens the
   * virtual device, and a meter still pointed at the old (stopped) stream would
   * read silence and cry wolf.
   */
  onStudioStreamChange(cb: (s: MediaStream | null) => void): () => void {
    this.studioStreamListeners.add(cb);
    return () => this.studioStreamListeners.delete(cb);
  }
  private notifyStudioStream() {
    this.studioStreamListeners.forEach((cb) => cb(this.studioStream));
  }

  /** Fires when our own sharing stops, including via the browser's own bar. */
  onScreenShareEnded(cb: () => void): () => void {
    this.screenEndedListeners.add(cb);
    return () => this.screenEndedListeners.delete(cb);
  }

  private async loadDevice(): Promise<Device> {
    if (this.device) return this.device;
    // Memoize the in-flight load: producing and consuming can start at the same
    // moment (a late joiner replays the other side's producers while sending
    // its own), and two concurrent loads would build two Devices, leaving the
    // transports of the discarded one dangling.
    if (!this.deviceP) {
      this.deviceP = (async () => {
        this.send({ type: 'get_router_rtp_capabilities' });
        const { rtpCapabilities } = await this.waitFor('router_rtp_capabilities');
        const device = new Device();
        await device.load({ routerRtpCapabilities: rtpCapabilities });
        this.device = device;
        return device;
      })();
    }
    return this.deviceP;
  }

  private ensureSendTransport(device: Device): Promise<Transport> {
    if (this.sendTransport) return Promise.resolve(this.sendTransport);
    // Memoize the in-flight creation so concurrent producers share one transport.
    if (!this.sendTransportP) {
      this.sendTransportP = (async () => {
        this.send({ type: 'create_send_transport' });
        const { params } = await this.waitFor('send_transport_created');
        const transport = device.createSendTransport(params);

        transport.on('connect', async ({ dtlsParameters }, callback, errback) => {
          try {
            this.send({ type: 'connect_transport', direction: 'send', dtlsParameters });
            await this.waitFor('transport_connected', (m) => m.direction === 'send');
            callback();
          } catch (e) {
            errback(e as Error);
          }
        });

        transport.on('produce', async ({ kind, rtpParameters, appData }, callback, errback) => {
          try {
            // The source rides in appData -- without forwarding it the server
            // files a shared screen as the camera and overwrites it.
            const source = asMediaSource((appData as any)?.source);
            this.send({ type: 'produce', kind, source, rtpParameters });
            const { producerId } = await this.waitFor(
              'produced',
              (m) => m.kind === kind && asMediaSource(m.source) === source,
            );
            callback({ id: producerId });
          } catch (e) {
            errback(e as Error);
          }
        });

        this.watchTransport(transport, 'send');
        this.sendTransport = transport;
        return transport;
      })();
    }
    return this.sendTransportP;
  }

  private ensureRecvTransport(device: Device): Promise<Transport> {
    if (this.recvTransport) return Promise.resolve(this.recvTransport);
    // Memoize: audio and video new_producer events fire nearly together, so two
    // concurrent consume() calls must share a single recv transport (otherwise
    // the second create_recv_transport overwrites the first on the server).
    if (!this.recvTransportP) {
      this.recvTransportP = (async () => {
        this.send({ type: 'create_recv_transport' });
        const { params } = await this.waitFor('recv_transport_created');
        const transport = device.createRecvTransport(params);

        transport.on('connect', async ({ dtlsParameters }, callback, errback) => {
          try {
            this.send({ type: 'connect_transport', direction: 'recv', dtlsParameters });
            await this.waitFor('transport_connected', (m) => m.direction === 'recv');
            callback();
          } catch (e) {
            errback(e as Error);
          }
        });

        this.watchTransport(transport, 'recv');
        this.recvTransport = transport;
        this.startInboundWatch();
        return transport;
      })();
    }
    return this.recvTransportP;
  }

  /** Store the acquired camera+mic stream (for local preview) before producing. */
  setLocalStream(stream: MediaStream): void {
    this.localStream = stream;
    // A phone says which way its camera points; a desktop webcam says nothing
    // and is treated as facing the user.
    const facing = stream.getVideoTracks()[0]?.getSettings?.().facingMode;
    this.facing = facing === 'environment' ? 'environment' : 'user';
  }

  /** Which way the camera currently being sent points. */
  cameraFacing(): CameraFacing {
    return this.facing;
  }

  private async openCamera(video: MediaTrackConstraints): Promise<MediaStreamTrack> {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: false, video });
    const [track] = stream.getVideoTracks();
    if (!track) throw new Error('no video track');
    return track;
  }

  /**
   * Flip between the front and the back camera mid-call, so someone can show
   * what is around them instead of turning the phone over and filming blind.
   *
   * The new track is swapped into the existing producer (replaceTrack), which
   * needs no renegotiation: the far side keeps the same consumer and the same
   * track object and simply starts getting the other camera's frames. The mic
   * is not touched at all.
   *
   * The old camera is stopped BEFORE the new one is opened. Phones generally
   * cannot run two captures at once -- Android Chrome fails the second with
   * NotReadableError, iOS Safari silently mutes the first -- so "open, then
   * swap" only works on desktops. The price is that a failed switch has to
   * reopen the previous camera, which is what the fallback below does.
   *
   * Returns the new local stream (a new object, so previews re-attach), or
   * throws CameraSwitchError with the previous camera back in place.
   */
  async switchCamera(): Promise<MediaStream> {
    const stream = this.localStream;
    const oldTrack = stream?.getVideoTracks()[0];
    if (!stream || !oldTrack) throw new CameraSwitchError('failed');

    let cameras: MediaDeviceInfo[] = [];
    try {
      cameras = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
    } catch { /* treated as "no second camera" below */ }
    if (cameras.length < 2) throw new CameraSwitchError('no-second-camera');

    const previousFacing = this.facing;
    const previousDeviceId = oldTrack.getSettings().deviceId;
    const wasEnabled = oldTrack.enabled;
    const target: CameraFacing = previousFacing === 'user' ? 'environment' : 'user';

    oldTrack.stop();

    let fresh: MediaStreamTrack | null = null;
    let facing: CameraFacing = target;
    try {
      // `exact`, or a phone is free to hand back the camera it already had.
      fresh = await this.openCamera({ facingMode: { exact: target } });
    } catch (e) {
      // No camera with that facing: a desktop with two webcams, where facing
      // means nothing. Take the next device in the list instead. Only for
      // "no such camera" -- a camera that exists but would not start is a
      // failure to report, not a cue to grab some other lens.
      const unmatched = ['OverconstrainedError', 'NotFoundError', 'TypeError'].includes((e as Error)?.name);
      const at = cameras.findIndex((c) => c.deviceId === previousDeviceId);
      const next = cameras[(at + 1) % cameras.length];
      if (unmatched && next?.deviceId && next.deviceId !== previousDeviceId) {
        try {
          fresh = await this.openCamera({ deviceId: { exact: next.deviceId } });
          const reported = fresh.getSettings().facingMode;
          facing = reported === 'environment' || (!reported && /back|rear|environment|задн|тыл/i.test(next.label))
            ? 'environment'
            : 'user';
        } catch { /* fall through to restoring the previous camera */ }
      }
    }

    if (!fresh) {
      let restored: MediaStreamTrack | null = null;
      for (const constraints of [
        previousDeviceId ? { deviceId: { exact: previousDeviceId } } : null,
        { facingMode: previousFacing },
        {},
      ] as (MediaTrackConstraints | null)[]) {
        if (!constraints || restored) continue;
        try { restored = await this.openCamera(constraints); } catch { /* try the looser one */ }
      }
      // Nothing opens: the dead track stays in the stream on purpose, the
      // next reconnect sees it ended and re-acquires the camera from scratch.
      if (!restored) throw new CameraSwitchError('lost');
      await this.installCameraTrack(stream, restored, wasEnabled);
      throw new CameraSwitchError('failed');
    }

    await this.installCameraTrack(stream, fresh, wasEnabled);
    this.facing = facing;
    return this.localStream ?? stream;
  }

  /** Put a new camera track on the wire and into the local stream. */
  private async installCameraTrack(previous: MediaStream, track: MediaStreamTrack, enabled: boolean): Promise<void> {
    // "Camera off" is a disabled track, and that survives a switch.
    track.enabled = enabled;
    // A new stream object rather than add/removeTrack on the old one: every
    // <video> showing it re-attaches, which Safari needs to pick up the swap.
    this.localStream = new MediaStream([...previous.getAudioTracks(), track]);

    const producer = this.producers.get('video_camera');
    if (!producer || producer.closed) return; // between sessions; the next startProducing sends it
    try {
      await producer.replaceTrack({ track });
      // mediasoup-client switches a replaced track back on whenever the
      // producer is not paused, and "camera off" here is a disabled track on
      // a running producer -- so say it again, or flipping the camera while
      // it is off would quietly put the person back on air.
      track.enabled = enabled;
    } catch (e) {
      // The seamless path failed; send it as a fresh producer instead. The
      // server replaces the old one and the others re-consume -- a visible
      // blink, but the picture comes back.
      console.warn('[WebRTC] replaceTrack failed, re-producing the camera', e);
      const transport = this.sendTransport;
      try {
        if (transport && !transport.closed) await this.produceTrack(transport, track, 'camera');
      } catch (e2) {
        // Nothing more to try on this wiring; the media watchdog or the next
        // reconnect rebuilds it from the local stream, which is already right.
        console.warn('[WebRTC] re-producing the camera failed', e2);
      }
    }
  }

  /** Produce the already-acquired local stream (call AFTER matched). */
  async startProducing(): Promise<void> {
    if (!this.localStream) return;
    const device = await this.loadDevice();
    const transport = await this.ensureSendTransport(device);
    for (const track of this.localStream.getTracks()) {
      await this.produceTrack(transport, track, 'camera');
    }
    // A reconnect mid-share has to put the screen back up too, otherwise the
    // other side silently loses it.
    if (this.screenStream) {
      for (const track of this.screenStream.getTracks()) {
        if (track.readyState === 'live') await this.produceTrack(transport, track, 'screen');
      }
    }
    if (this.studioStream) {
      const live = this.studioStream.getAudioTracks().some((t) => t.readyState === 'live');
      // A virtual device can disappear with the DAW; re-open it rather than
      // re-producing a dead track.
      if (!live) await this.openStudioCapture(this.studioDeviceId);
      for (const track of this.studioStream.getAudioTracks()) {
        if (track.readyState === 'live') await this.produceTrack(transport, track, 'music');
      }
    }
  }

  private async openStudioCapture(deviceId: string | null): Promise<MediaStream> {
    this.studioStream?.getTracks().forEach((t) => t.stop());
    const audio: MediaTrackConstraints = { ...STUDIO_CONSTRAINTS };
    if (deviceId) audio.deviceId = { exact: deviceId };
    const stream = await navigator.mediaDevices.getUserMedia({ audio, video: false });
    this.studioStream = stream;
    this.studioDeviceId = deviceId;
    this.notifyStudioStream();
    return stream;
  }

  /**
   * Send a studio feed from a chosen input (a virtual device fed by the DAW) as
   * its own stream, alongside the mic rather than instead of it -- so the
   * engineer can talk over the mix and the listener can balance the two.
   */
  async startStudioAudio(deviceId: string | null): Promise<MediaStream> {
    const stream = await this.openStudioCapture(deviceId);
    const device = await this.loadDevice();
    const transport = await this.ensureSendTransport(device);
    for (const track of stream.getAudioTracks()) {
      await this.produceTrack(transport, track, 'music');
    }
    return stream;
  }

  stopStudioAudio(): void {
    const producer = this.producers.get('audio_music');
    if (producer) {
      producer.close();
      this.producers.delete('audio_music');
      this.send({ type: 'stop_produce', kind: 'audio', source: 'music' });
    }
    this.studioStream?.getTracks().forEach((t) => t.stop());
    this.studioStream = null;
    this.notifyStudioStream();
  }

  private async produceTrack(transport: Transport, track: MediaStreamTrack, source: MediaSource): Promise<void> {
    const key = `${track.kind}_${source}`;
    this.producers.get(key)?.close();
    this.producers.delete(key);
    // stopTracks:false -- mediasoup-client's default kills the underlying
    // track when the producer closes, which on a reconnect would end the
    // camera we are about to re-produce from. Capture is owned by
    // stopProducing()/stopScreenShare(), which stop the tracks explicitly.
    const producer = await transport.produce({
      track,
      stopTracks: false,
      appData: { source },
      // Stereo and a real bitrate only for the studio feed: forcing them on a
      // mic would triple its bandwidth for nothing.
      ...(source === 'music'
        ? {
            codecOptions: {
              opusStereo: true,
              opusFec: true,
              opusDtx: false, // DTX cuts "silence" -- i.e. quiet passages
              opusMaxPlaybackRate: 48000,
              opusMaxAverageBitrate: STUDIO_BITRATE,
            },
          }
        : {}),
    });
    this.producers.set(key, producer);
    console.log('[WebRTC] producing', track.kind, source);
  }

  /**
   * Start sharing the screen as a second video stream (plus tab audio when the
   * browser offers it), leaving the camera up so the other side still sees a
   * face next to the slides.
   */
  async startScreenShare(): Promise<MediaStream> {
    const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
    this.screenStream = stream;

    // The browser's own "Stop sharing" bar bypasses our UI entirely, so the
    // track's own end event is the only reliable place to tear down.
    stream.getVideoTracks()[0]?.addEventListener('ended', () => {
      if (this.screenStream === stream) {
        this.stopScreenShare();
        this.screenEndedListeners.forEach((cb) => cb());
      }
    });

    const device = await this.loadDevice();
    const transport = await this.ensureSendTransport(device);
    for (const track of stream.getTracks()) {
      await this.produceTrack(transport, track, 'screen');
    }
    return stream;
  }

  stopScreenShare(): void {
    for (const kind of ['video', 'audio']) {
      const key = `${kind}_screen`;
      const producer = this.producers.get(key);
      if (!producer) continue;
      producer.close();
      this.producers.delete(key);
      this.send({ type: 'stop_produce', kind, source: 'screen' });
    }
    this.screenStream?.getTracks().forEach((t) => t.stop());
    this.screenStream = null;
  }

  /** Enable/disable the local mic at the source (turn-based gating). */
  setAudioEnabled(on: boolean): void {
    this.localStream?.getAudioTracks().forEach((t) => { t.enabled = on; });
  }

  /** Enable/disable the local camera at the source. */
  setVideoEnabled(on: boolean): void {
    this.localStream?.getVideoTracks().forEach((t) => { t.enabled = on; });
  }

  /** Drop just the remote side, keeping our own capture and transports alive. */
  cleanupRemote(): void {
    this.consumers.forEach((c) => c.close());
    this.consumers.clear();
    this.clearRemoteMaps();
    this.notifyRemote();
    this.notifyRemoteScreen();
    this.notifyRemoteMusic();
  }

  private clearRemoteMaps(): void {
    this.remoteStreams.clear();
    this.remoteScreenStreams.clear();
    this.remoteMusicStreams.clear();
  }

  stopProducing(): void {
    this.producers.forEach((p) => p.close());
    this.producers.clear();
    this.localStream?.getTracks().forEach((t) => t.stop());
    this.localStream = null;
  }

  /** Consume one stream (kind + source) of the other peer's media. */
  async consume(producerPeerId: string, kind: 'audio' | 'video', source: MediaSource = 'camera'): Promise<void> {
    const device = await this.loadDevice();
    const transport = await this.ensureRecvTransport(device);

    this.send({ type: 'consume', producerPeerId, kind, source, rtpCapabilities: device.rtpCapabilities });
    // Camera and screen answers of the same kind are in flight together, so the
    // waiter has to match on source as well or they resolve each other.
    const { params } = await this.waitFor(
      'consumed',
      (m) => m.kind === kind && asMediaSource(m.source) === source,
    );

    const consumer = await transport.consume({
      id: params.id,
      producerId: params.producerId,
      kind: params.kind,
      rtpParameters: params.rtpParameters,
    });
    const ckey = `${producerPeerId}_${kind}_${source}`;
    this.consumers.get(ckey)?.close();
    this.consumers.set(ckey, consumer);

    // Drop any stale track of this kind, then add the fresh one.
    const target = this.streamFor(producerPeerId, source);
    for (const t of target.getTracks()) {
      if (t.kind === kind) target.removeTrack(t);
    }
    target.addTrack(consumer.track);
    this.notifyFor(source);
    console.log('[WebRTC] consuming', kind, source, 'from', producerPeerId);
  }

  /** The other side stopped one stream (typically: stopped sharing). */
  closeRemoteStream(producerPeerId: string, kind: 'audio' | 'video', source: MediaSource): void {
    const ckey = `${producerPeerId}_${kind}_${source}`;
    const consumer = this.consumers.get(ckey);
    if (consumer) {
      consumer.close();
      this.consumers.delete(ckey);
    }
    const target = this.streamFor(producerPeerId, source);
    for (const t of target.getTracks()) {
      if (t.kind === kind) target.removeTrack(t);
    }
    if (target.getTracks().length === 0) {
      const map =
        source === 'screen' ? this.remoteScreenStreams
        : source === 'music' ? this.remoteMusicStreams
        : this.remoteStreams;
      map.delete(producerPeerId);
    }
    this.notifyFor(source);
  }

  /** Forget one peer entirely -- they left the room. */
  removePeer(peerId: string): void {
    for (const [key, consumer] of this.consumers) {
      if (key.startsWith(peerId + "_")) {
        consumer.close();
        this.consumers.delete(key);
      }
    }
    this.remoteStreams.delete(peerId);
    this.remoteScreenStreams.delete(peerId);
    this.remoteMusicStreams.delete(peerId);
    this.notifyRemote();
    this.notifyRemoteScreen();
    this.notifyRemoteMusic();
  }

  private streamFor(peerId: string, source: MediaSource): MediaStream {
    const map =
      source === 'screen' ? this.remoteScreenStreams
      : source === 'music' ? this.remoteMusicStreams
      : this.remoteStreams;
    let st = map.get(peerId);
    if (!st) {
      st = new MediaStream();
      map.set(peerId, st);
    }
    return st;
  }

  /** Told when the media path is gone and the wiring has to be rebuilt. */
  onMediaFailure(cb: (reason: string) => void): void {
    this.mediaFailureListeners.add(cb);
  }

  private reportMediaFailure(reason: string): void {
    if (this.mediaDead) return;
    this.mediaDead = true;
    this.stopMediaWatch();
    console.warn(`[webrtc] media path lost: ${reason}`);
    this.mediaFailureListeners.forEach((cb) => cb(reason));
  }

  /**
   * `failed` is terminal, so act at once. `disconnected` is often a blip the
   * browser repairs by itself, so give it a grace window and only give up if it
   * has not come back.
   */
  private watchTransport(transport: Transport, label: 'send' | 'recv'): void {
    transport.on('connectionstatechange', (state) => {
      if (state === 'failed') {
        this.reportMediaFailure(`${label} transport failed`);
        return;
      }
      if (state === 'disconnected') {
        if (this.iceGraceTimer !== null) return;
        this.iceGraceTimer = window.setTimeout(() => {
          this.iceGraceTimer = null;
          if (transport.connectionState !== 'connected') {
            this.reportMediaFailure(`${label} transport stayed disconnected`);
          }
        }, ICE_DISCONNECT_GRACE_MS);
        return;
      }
      if (state === 'connected' && this.iceGraceTimer !== null) {
        window.clearTimeout(this.iceGraceTimer);
        this.iceGraceTimer = null;
      }
    });
  }

  /**
   * ICE state is not enough: a path can report `connected` while no packets
   * come through it at all (a middlebox that keeps the pinholes but drops the
   * media). Counting inbound bytes catches that case.
   */
  private startInboundWatch(): void {
    if (this.inboundTimer !== null) return;
    this.lastInboundBytes = 0;
    this.starvedTicks = 0;
    this.inboundTimer = window.setInterval(() => void this.pollInbound(), INBOUND_POLL_MS);
  }

  private async pollInbound(): Promise<void> {
    const transport = this.recvTransport;
    // Nothing to receive yet -- alone in the room, or still wiring up.
    if (!transport || this.consumers.size === 0) {
      this.starvedTicks = 0;
      this.lastInboundBytes = 0;
      this.watchedConsumers = 0;
      return;
    }

    // Someone joined or left: the byte total is about to jump or drop for
    // reasons that say nothing about our own path. Start the count over.
    if (this.consumers.size !== this.watchedConsumers) {
      this.watchedConsumers = this.consumers.size;
      this.starvedTicks = 0;
      this.lastInboundBytes = 0;
      return;
    }

    let bytes = 0;
    try {
      const report = await transport.getStats();
      report.forEach((entry: any) => {
        if (entry.type === 'inbound-rtp' && typeof entry.bytesReceived === 'number') {
          bytes += entry.bytesReceived;
        }
      });
    } catch {
      return; // a closing transport throws; the state handler owns that case
    }

    if (bytes > this.lastInboundBytes) {
      this.lastInboundBytes = bytes;
      this.starvedTicks = 0;
      return;
    }
    // Never judge a path that has not yet delivered a single byte: that is a
    // stream still being set up, or a peer who has not started sending.
    if (this.lastInboundBytes === 0) {
      this.starvedTicks = 0;
      return;
    }
    if (++this.starvedTicks >= INBOUND_STARVED_TICKS) {
      this.reportMediaFailure('no inbound media for ~30s');
    }
  }

  private stopMediaWatch(): void {
    if (this.iceGraceTimer !== null) {
      window.clearTimeout(this.iceGraceTimer);
      this.iceGraceTimer = null;
    }
    if (this.inboundTimer !== null) {
      window.clearInterval(this.inboundTimer);
      this.inboundTimer = null;
    }
    this.starvedTicks = 0;
    this.lastInboundBytes = 0;
    this.watchedConsumers = 0;
  }

  private notifyFor(source: MediaSource): void {
    if (source === 'screen') this.notifyRemoteScreen();
    else if (source === 'music') this.notifyRemoteMusic();
    else this.notifyRemote();
  }

  /**
   * Drop everything tied to the old socket -- producers, consumers, transports,
   * device -- but keep the camera/mic capture alive. A reconnect gets a fresh
   * peerId server-side, so the whole SFU wiring has to be rebuilt, but
   * re-prompting for the camera on every blip would be worse than the blip.
   */
  resetTransports(): void {
    // New generation: stop the old watchers and re-arm the one-shot report.
    this.stopMediaWatch();
    this.mediaDead = false;
    this.producers.forEach((p) => p.close());
    this.producers.clear();
    this.consumers.forEach((c) => c.close());
    this.consumers.clear();
    this.clearRemoteMaps();
    this.notifyRemoteScreen();
    this.notifyRemoteMusic();
    this.sendTransport?.close();
    this.sendTransport = null;
    this.sendTransportP = null;
    this.recvTransport?.close();
    this.recvTransport = null;
    this.recvTransportP = null;
    this.device = null;
    this.deviceP = null;
    this.notifyRemote();
  }

  cleanup(): void {
    this.stopMediaWatch();
    this.mediaDead = true; // leaving on purpose: no recovery wanted
    this.stopProducing();
    this.screenStream?.getTracks().forEach((t) => t.stop());
    this.screenStream = null;
    this.studioStream?.getTracks().forEach((t) => t.stop());
    this.studioStream = null;
    this.consumers.forEach((c) => c.close());
    this.consumers.clear();
    this.clearRemoteMaps();
    this.notifyRemoteScreen();
    this.notifyRemoteMusic();
    this.sendTransport?.close();
    this.sendTransport = null;
    this.sendTransportP = null;
    this.recvTransport?.close();
    this.recvTransport = null;
    this.recvTransportP = null;
    this.device = null;
    this.deviceP = null;
    this.notifyRemote();
  }
}
