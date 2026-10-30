import {
  WebSocketGateway,
  SubscribeMessage,
  OnGatewayConnection,
  OnGatewayDisconnect,
  MessageBody,
  ConnectedSocket,
} from '@nestjs/websockets';
import { WebSocket } from 'ws';
import { Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { MediaSource, MediasoupService } from '../mediasoup/mediasoup.service';
import { v4 as uuidv4 } from 'uuid';
import { CallLog } from './call-log';

/**
 * Seats per room. One vCPU shares this box with the battle, and every extra
 * participant costs the SFU an outgoing stream for each of the others, so this
 * is deliberately a knob rather than a constant: measure, then set it to the
 * measured ceiling minus one.
 */
const MAX_PEERS = Number(process.env.CALL_MAX_PEERS ?? 4);

/**
 * Floor control for the studio feed. Several people sending 256kbps mixes at
 * once is noise, not collaboration -- in a producer session one person plays
 * their track while the rest listen, then hands over. The floor is that turn,
 * and the server enforces it: producing `music` without holding it is refused,
 * so a stale client cannot talk over whoever has it.
 */
type Floor = { peerId: string };

/**
 * Heartbeat. Once the call is up all the media rides UDP and this WS goes
 * completely idle, so anything along the path that drops idle TCP mappings
 * (CGNAT, consumer routers, corporate firewalls) silently kills signaling --
 * and because handleDisconnect tears down the peer's mediasoup transports,
 * a dead socket takes the call with it. Observed live on 2026-10-08: one side
 * dropped every 599-600s on the dot for 1.5h while the other held. An
 * app-level ping keeps real data frames flowing both ways; the missed-pong
 * check reaps peers whose socket died without a close frame, so their slot in
 * the room is freed instead of sitting zombie.
 */
const PING_INTERVAL_MS = 25_000;
const MISSED_PONGS_BEFORE_DROP = 2;

/**
 * Door policy. A room name is a public path -- anyone who knows or guesses
 * `/myroom` could walk in, and with MAX_PEERS=2 a stranger taking the slot locks
 * the owner out. So the first peer in holds the door: later arrivals wait in a
 * lobby until they are let in.
 *
 * Approval is remembered as a pass, because the 10-minute reconnect fix means
 * sockets legitimately die and come back; without a pass the host would have to
 * re-admit the same person all evening. Passes live in memory and die with the
 * room, which is the right lifetime for a personal call.
 */
const KNOCK_TIMEOUT_MS = 90_000;

/**
 * Plain 1:1 video calling on named rooms -- the rap battle stripped of the
 * beat, the turns and the queue. Lives on its own WS path so the battle
 * gateway is untouched; both share the single mediasoup router.
 *
 * A room is just a name from the URL (meet.sharpwebsite.com/<name>), so a
 * personal link is permanent without any storage: whoever opens it first waits,
 * the second one joins and the call starts.
 */
@WebSocketGateway({ path: '/callws' })
export class CallGateway implements OnGatewayConnection, OnGatewayDisconnect, OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(CallGateway.name);
  private peers = new Map<string, WebSocket>();
  private wsToPeer = new Map<WebSocket, string>();
  private rooms = new Map<string, Set<string>>();
  private peerRoom = new Map<string, string>();
  private missedPongs = new Map<string, number>();
  private heartbeat: NodeJS.Timeout | null = null;
  /** room -> peerId of whoever holds the door */
  private hosts = new Map<string, string>();
  /** room -> passes handed out to admitted peers */
  private passes = new Map<string, Set<string>>();
  /** peerId -> pending knock (room + the timer that gives up on it) */
  private knocks = new Map<string, { room: string; timer: NodeJS.Timeout }>();
  /** room -> who currently holds the studio floor */
  private floors = new Map<string, Floor>();
  /**
   * peerId -> the browser it belongs to. A peerId is one socket; a browser
   * that re-opens the room link (back from Telegram, a second tab, a reload
   * that outran the reaper) gets a new peerId and, without this, a second seat
   * next to its own ghost. The identity is a random id the client keeps in
   * localStorage, so the same browser is recognised and REPLACES its previous
   * seat instead of adding one.
   */
  private identities = new Map<string, string>();

  /**
   * Who is sitting with the camera off, per room. A disabled camera does not
   * stop the video -- the browser keeps sending black frames -- so a receiver
   * cannot tell "switched off" from "broken" by looking at the track. Only the
   * sender knows, so the sender says it and the server keeps the room's list
   * for whoever joins later.
   */
  private camerasOff = new Map<string, Set<string>>();

  /** One line per finished call for the owner's daily report. */
  private readonly callLog = new CallLog();

  constructor(private readonly mediasoup: MediasoupService) {}

  onModuleInit() {
    this.heartbeat = setInterval(() => this.tickHeartbeat(), PING_INTERVAL_MS);
  }

  onModuleDestroy() {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
  }

  private tickHeartbeat() {
    for (const [peerId, ws] of this.peers) {
      if (ws.readyState !== WebSocket.OPEN) continue;

      const missed = this.missedPongs.get(peerId) ?? 0;
      if (missed >= MISSED_PONGS_BEFORE_DROP) {
        this.logger.warn(`Call peer ${peerId} missed ${missed} pongs -- terminating socket`);
        ws.terminate();
        continue;
      }

      this.missedPongs.set(peerId, missed + 1);
      this.send(ws, { type: 'ping', t: Date.now() });
    }
  }

  // The second argument is the HTTP upgrade request (platform-ws passes it
  // through); it carries the client's address, which the socket itself does
  // not once nginx is in front.
  handleConnection(ws: WebSocket, req?: { headers?: Record<string, string | string[] | undefined>; socket?: { remoteAddress?: string } }) {
    const peerId = uuidv4();
    this.peers.set(peerId, ws);
    this.wsToPeer.set(ws, peerId);
    this.missedPongs.set(peerId, 0);
    this.callLog.connection(peerId, req);
    this.send(ws, { type: 'connected', peerId });
  }

  handleDisconnect(ws: WebSocket) {
    const peerId = this.wsToPeer.get(ws);
    if (!peerId) return;
    this.wsToPeer.delete(ws);
    this.peers.delete(peerId);
    this.missedPongs.delete(peerId);
    this.clearKnock(peerId);
    this.removeFromRoom(peerId);
    this.identities.delete(peerId);
    this.callLog.forget(peerId);
    this.mediasoup.cleanup(peerId);
    this.logger.log(`Call peer disconnected: ${peerId}`);
  }

  @SubscribeMessage('pong')
  handlePong(@ConnectedSocket() ws: WebSocket) {
    const peerId = this.wsToPeer.get(ws);
    if (peerId) this.missedPongs.set(peerId, 0);
  }

  @SubscribeMessage('join_call')
  handleJoinCall(@ConnectedSocket() ws: WebSocket, @MessageBody() data: any) {
    const peerId = this.wsToPeer.get(ws);
    if (!peerId) return;

    const room = this.normalizeRoom(data?.room);
    if (!room) {
      this.send(ws, { type: 'call_error', message: 'Некорректное имя комнаты' });
      return;
    }

    // Re-joining the same room is a no-op rather than a duplicate entry.
    if (this.peerRoom.get(peerId) === room) return;
    this.removeFromRoom(peerId);
    this.clearKnock(peerId);

    const identity = typeof data?.identity === 'string' && data.identity.length <= 128 ? data.identity : null;
    if (identity) this.identities.set(peerId, identity);

    const members = this.rooms.get(room) ?? new Set<string>();

    // The same browser again. Its old seat is a ghost (the socket died without
    // a close frame, or the old tab is still open and about to lose) -- take
    // the seat over rather than add a second one, and do it before counting
    // seats, because the ghost is what fills the room.
    const stale = identity ? this.findSameBrowser(room, identity, peerId) : null;
    let tookOverSeat = false;
    if (stale) {
      tookOverSeat = this.evictForReplacement(stale, peerId, room);
    }

    if (members.size >= MAX_PEERS) {
      this.send(ws, { type: 'room_full', room });
      return;
    }

    // An empty room has no door: whoever arrives first holds it from now on.
    // A browser that already had a seat is let straight back in: the identity
    // match is the proof, the pass is only needed on a fresh browser.
    const roomPasses = this.passes.get(room);
    const pass = typeof data?.pass === 'string' ? data.pass : null;
    const admitted = members.size === 0 || tookOverSeat || (pass !== null && roomPasses?.has(pass) === true);

    if (!admitted) {
      const hostId = this.hosts.get(room);
      const host = hostId ? this.peers.get(hostId) : undefined;
      if (!host) {
        // Door held by nobody reachable -- let them in rather than strand them.
        this.admit(ws, peerId, room, members);
        return;
      }
      const timer = setTimeout(() => {
        this.knocks.delete(peerId);
        this.send(ws, { type: 'knock_timeout' });
      }, KNOCK_TIMEOUT_MS);
      this.knocks.set(peerId, { room, timer });
      this.send(ws, { type: 'awaiting_approval', room });
      this.send(host, { type: 'knock', peerId });
      this.logger.log(`Peer ${peerId} is knocking on room "${room}"`);
      return;
    }

    this.admit(ws, peerId, room, members);
  }

  /** Another peerId in (or knocking on) this room that belongs to the same browser. */
  private findSameBrowser(room: string, identity: string, selfId: string): string | null {
    for (const id of this.rooms.get(room) ?? []) {
      if (id !== selfId && this.identities.get(id) === identity) return id;
    }
    for (const [id, knock] of this.knocks) {
      if (id !== selfId && knock.room === room && this.identities.get(id) === identity) return id;
    }
    return null;
  }

  /**
   * Push the previous seat of the same browser out so the new socket can take
   * it. Returns true when the old peer actually held a seat (as opposed to
   * merely knocking), i.e. the newcomer is already approved. The door and the
   * floor are handled here rather than by removeFromRoom: the door stays with
   * this browser instead of wandering to whoever else is in the room, and the
   * floor is released because the music that justified it died with the old
   * socket.
   */
  private evictForReplacement(stale: string, fresh: string, room: string): boolean {
    const old = this.peers.get(stale);
    if (old) this.send(old, { type: 'replaced' });

    const wasKnocking = this.knocks.has(stale);
    this.clearKnock(stale);

    const members = this.rooms.get(room);
    const hadSeat = members?.has(stale) === true;
    if (hadSeat && members) {
      members.delete(stale);
      this.peerRoom.delete(stale);
      this.camerasOff.get(room)?.delete(stale);
      this.callLog.leave(room, stale, this.identities.get(stale) ?? null, members.size);
      if (this.floors.get(room)?.peerId === stale) this.clearFloor(room);
      if (this.hosts.get(room) === stale) this.hosts.set(room, fresh);
      for (const otherId of members) {
        const other = this.peers.get(otherId);
        if (other) this.send(other, { type: 'peer_left', peerId: stale });
      }
      this.mediasoup.cleanup(stale);
    }

    // Close after the message so the old tab learns why; its disconnect finds
    // nothing left to tear down.
    this.identities.delete(stale);
    if (old) old.close();
    this.logger.log(`Peer ${fresh} replaces ${stale} in room "${room}" (${hadSeat ? 'seat' : wasKnocking ? 'knock' : 'none'})`);
    return hadSeat;
  }

  /** Put a peer in the room for real and wire up both sides' media. */
  private admit(ws: WebSocket, peerId: string, room: string, members: Set<string>) {
    const others = [...members];
    members.add(peerId);
    this.rooms.set(room, members);
    this.peerRoom.set(peerId, room);
    this.callLog.join(room, peerId, this.identities.get(peerId) ?? null, members.size);

    if (!this.hosts.has(room)) this.hosts.set(room, peerId);

    // One pass per admitted peer, replayed on reconnect so the host is not
    // asked to approve the same person again.
    const pass = uuidv4();
    const roomPasses = this.passes.get(room) ?? new Set<string>();
    roomPasses.add(pass);
    this.passes.set(room, roomPasses);

    this.send(ws, {
      type: 'call_joined',
      room,
      peerId,
      peers: others,
      pass,
      isHost: this.hosts.get(room) === peerId,
      maxPeers: MAX_PEERS,
      floor: this.floors.get(room)?.peerId ?? null,
      camerasOff: [...(this.camerasOff.get(room) ?? [])],
    });
    for (const otherId of others) {
      const other = this.peers.get(otherId);
      if (other) this.send(other, { type: 'peer_joined', peerId });
      // The peer already in the room produced before this one connected, so no
      // produce event will fire for it -- replay its existing producers or the
      // late joiner sees a black screen.
      for (const { kind, source } of this.mediasoup.producerList(otherId)) {
        this.send(ws, { type: 'new_producer', producerPeerId: otherId, kind, source });
      }
    }
    this.logger.log(`Peer ${peerId} joined room "${room}" (${members.size}/${MAX_PEERS})`);
  }

  @SubscribeMessage('take_floor')
  handleTakeFloor(@ConnectedSocket() ws: WebSocket) {
    const peerId = this.wsToPeer.get(ws);
    if (!peerId) return;
    const room = this.peerRoom.get(peerId);
    if (!room) return;

    const current = this.floors.get(room);
    if (current && current.peerId !== peerId && this.peers.has(current.peerId)) {
      this.send(ws, { type: 'floor_busy', peerId: current.peerId });
      return;
    }
    this.setFloor(room, peerId);
  }

  @SubscribeMessage('camera_state')
  handleCameraState(@ConnectedSocket() ws: WebSocket, @MessageBody() data: any) {
    const peerId = this.wsToPeer.get(ws);
    if (!peerId) return;
    const room = this.peerRoom.get(peerId);
    if (!room) return;

    const on = data?.on !== false;
    const off = this.camerasOff.get(room) ?? new Set<string>();
    if (on) off.delete(peerId);
    else off.add(peerId);
    this.camerasOff.set(room, off);
    this.broadcast(room, { type: 'peer_camera', peerId, on });
  }

  @SubscribeMessage('release_floor')
  handleReleaseFloor(@ConnectedSocket() ws: WebSocket) {
    const peerId = this.wsToPeer.get(ws);
    if (!peerId) return;
    const room = this.peerRoom.get(peerId);
    if (!room || this.floors.get(room)?.peerId !== peerId) return;
    this.clearFloor(room);
  }

  private setFloor(room: string, peerId: string) {
    this.floors.set(room, { peerId });
    this.broadcast(room, { type: 'floor_changed', peerId });
    this.logger.log(`Floor in "${room}" -> ${peerId}`);
  }

  private clearFloor(room: string) {
    if (!this.floors.delete(room)) return;
    // Whoever had it may still be producing music; tell everyone to drop it.
    this.broadcast(room, { type: 'floor_changed', peerId: null });
  }

  private broadcast(room: string, payload: any) {
    for (const id of this.rooms.get(room) ?? []) {
      const ws = this.peers.get(id);
      if (ws) this.send(ws, payload);
    }
  }

  @SubscribeMessage('answer_knock')
  handleAnswerKnock(@ConnectedSocket() ws: WebSocket, @MessageBody() data: any) {
    const hostId = this.wsToPeer.get(ws);
    if (!hostId) return;
    const room = this.peerRoom.get(hostId);
    // Only the peer actually holding the door may answer.
    if (!room || this.hosts.get(room) !== hostId) return;

    const guestId = String(data?.peerId ?? '');
    const knock = this.knocks.get(guestId);
    if (!knock || knock.room !== room) return;
    this.clearKnock(guestId);

    const guest = this.peers.get(guestId);
    if (!guest) return;

    if (!data?.allow) {
      this.send(guest, { type: 'knock_denied' });
      this.logger.log(`Host ${hostId} denied ${guestId} on room "${room}"`);
      return;
    }

    const members = this.rooms.get(room) ?? new Set<string>();
    if (members.size >= MAX_PEERS) {
      this.send(guest, { type: 'room_full', room });
      return;
    }
    this.admit(guest, guestId, room, members);
  }

  private clearKnock(peerId: string) {
    const knock = this.knocks.get(peerId);
    if (!knock) return;
    clearTimeout(knock.timer);
    this.knocks.delete(peerId);
  }

  @SubscribeMessage('leave_call')
  handleLeaveCall(@ConnectedSocket() ws: WebSocket) {
    const peerId = this.wsToPeer.get(ws);
    if (!peerId) return;
    this.removeFromRoom(peerId);
    this.mediasoup.cleanup(peerId);
    this.send(ws, { type: 'call_left' });
  }

  private normalizeRoom(raw: unknown): string | null {
    const room = String(raw ?? '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9а-яё_-]/gi, '');
    if (!room || room.length > 64) return null;
    return room;
  }

  private removeFromRoom(peerId: string) {
    const room = this.peerRoom.get(peerId);
    if (!room) return;
    this.peerRoom.delete(peerId);
    const members = this.rooms.get(room);
    if (!members) return;
    members.delete(peerId);
    this.camerasOff.get(room)?.delete(peerId);
    this.callLog.leave(room, peerId, this.identities.get(peerId) ?? null, members.size);
    if (members.size === 0) {
      // Nobody left: forget the room entirely, passes included, so a stale pass
      // cannot unlock a future call.
      this.rooms.delete(room);
      this.hosts.delete(room);
      this.passes.delete(room);
      this.floors.delete(room);
      this.camerasOff.delete(room);
      for (const [guestId, knock] of this.knocks) {
        if (knock.room !== room) continue;
        this.clearKnock(guestId);
        const guest = this.peers.get(guestId);
        if (guest) this.send(guest, { type: 'host_gone' });
      }
      return;
    }

    for (const otherId of members) {
      const other = this.peers.get(otherId);
      if (other) this.send(other, { type: 'peer_left', peerId });
    }

    // Do not leave the floor with someone who walked out.
    if (this.floors.get(room)?.peerId === peerId) this.clearFloor(room);

    // The door cannot be left unattended -- whoever remains takes it over, and
    // anyone still knocking is told to retry now that there is someone to ask.
    if (this.hosts.get(room) === peerId) {
      const [nextHost] = [...members];
      this.hosts.set(room, nextHost);
      const next = this.peers.get(nextHost);
      if (next) this.send(next, { type: 'host_changed', isHost: true });
      for (const [guestId, knock] of this.knocks) {
        if (knock.room !== room) continue;
        const guest = this.peers.get(guestId);
        if (guest) this.send(guest, { type: 'knock', retry: true });
        if (next) this.send(next, { type: 'knock', peerId: guestId });
      }
    }
  }

  private roommates(peerId: string): string[] {
    const room = this.peerRoom.get(peerId);
    if (!room) return [];
    return [...(this.rooms.get(room) ?? [])].filter((id) => id !== peerId);
  }

  // --- mediasoup signaling (same shapes the battle client already speaks) ----

  @SubscribeMessage('get_router_rtp_capabilities')
  handleGetRtpCapabilities(@ConnectedSocket() ws: WebSocket) {
    this.send(ws, { type: 'router_rtp_capabilities', rtpCapabilities: this.mediasoup.getRouterRtpCapabilities() });
  }

  @SubscribeMessage('create_send_transport')
  async handleCreateSendTransport(@ConnectedSocket() ws: WebSocket) {
    const peerId = this.wsToPeer.get(ws);
    if (!peerId) return;
    const params = await this.mediasoup.createWebRtcTransport(peerId);
    this.send(ws, { type: 'send_transport_created', params });
  }

  @SubscribeMessage('create_recv_transport')
  async handleCreateRecvTransport(@ConnectedSocket() ws: WebSocket) {
    const peerId = this.wsToPeer.get(ws);
    if (!peerId) return;
    const params = await this.mediasoup.createRecvTransport(peerId);
    this.send(ws, { type: 'recv_transport_created', params });
  }

  @SubscribeMessage('connect_transport')
  async handleConnectTransport(@ConnectedSocket() ws: WebSocket, @MessageBody() data: any) {
    const peerId = this.wsToPeer.get(ws);
    if (!peerId) return;
    await this.mediasoup.connectTransport(peerId, data.direction, data.dtlsParameters);
    this.send(ws, { type: 'transport_connected', direction: data.direction });
  }

  @SubscribeMessage('produce')
  async handleProduce(@ConnectedSocket() ws: WebSocket, @MessageBody() data: any) {
    const peerId = this.wsToPeer.get(ws);
    if (!peerId) return;
    const source = this.normalizeSource(data?.source);
    if (source === 'music') {
      const room = this.peerRoom.get(peerId);
      const holder = room ? this.floors.get(room)?.peerId : undefined;
      if (!room || (holder !== undefined && holder !== peerId)) {
        this.send(ws, { type: 'floor_busy', peerId: holder ?? null });
        return;
      }
      if (holder === undefined) this.setFloor(room, peerId);
    }
    const producerId = await this.mediasoup.produce(peerId, data.kind, data.rtpParameters, source);
    this.send(ws, { type: 'produced', producerId, kind: data.kind, source });

    for (const otherId of this.roommates(peerId)) {
      const other = this.peers.get(otherId);
      if (other) this.send(other, { type: 'new_producer', producerPeerId: peerId, kind: data.kind, source });
    }
  }

  /**
   * Drop a single stream -- screen sharing ends far more often than a call
   * does, and the other side has to hear about it or it keeps staring at a
   * frozen last frame.
   */
  @SubscribeMessage('stop_produce')
  handleStopProduce(@ConnectedSocket() ws: WebSocket, @MessageBody() data: any) {
    const peerId = this.wsToPeer.get(ws);
    if (!peerId) return;
    const source = this.normalizeSource(data?.source);
    const kind = data?.kind === 'audio' ? 'audio' : 'video';
    if (!this.mediasoup.closeProducer(peerId, kind, source)) return;

    const roomOfPeer = this.peerRoom.get(peerId);
    if (source === 'music' && roomOfPeer && this.floors.get(roomOfPeer)?.peerId === peerId) {
      this.clearFloor(roomOfPeer);
    }

    for (const otherId of this.roommates(peerId)) {
      const other = this.peers.get(otherId);
      if (other) this.send(other, { type: 'producer_closed', producerPeerId: peerId, kind, source });
    }
  }

  private normalizeSource(raw: unknown): MediaSource {
    if (raw === 'screen') return 'screen';
    if (raw === 'music') return 'music';
    return 'camera';
  }

  @SubscribeMessage('consume')
  async handleConsume(@ConnectedSocket() ws: WebSocket, @MessageBody() data: any) {
    const peerId = this.wsToPeer.get(ws);
    if (!peerId) return;
    try {
      const source = this.normalizeSource(data?.source);
      const params = await this.mediasoup.consume(peerId, data.producerPeerId, data.kind, data.rtpCapabilities, source);
      this.send(ws, { type: 'consumed', params, kind: data.kind, source });
    } catch (e) {
      this.send(ws, { type: 'error', message: (e as Error).message });
    }
  }

  private send(ws: WebSocket, data: any) {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data));
  }
}
