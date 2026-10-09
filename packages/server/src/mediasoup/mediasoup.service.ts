import { Injectable, OnModuleInit, Logger } from '@nestjs/common';
import * as mediasoup from 'mediasoup';
import { Router, Worker, WebRtcTransport, Producer, Consumer, DtlsParameters, RtpCapabilities, RtpParameters, MediaKind } from 'mediasoup/node/lib/types';

/**
 * A peer sends several streams at once -- mic, camera, screen (video + tab
 * audio) and `music`, a studio feed taken straight off a DAW through a virtual
 * audio device. So `kind` alone cannot identify a stream: everything is keyed
 * by kind+source. `camera` is the default, which is why the battle -- no screen
 * and no studio feed there -- keeps calling the same methods unchanged.
 */
export type MediaSource = 'camera' | 'screen' | 'music';

/** Every source a peer can be sending, in the order a late joiner gets them. */
export const MEDIA_SOURCES: MediaSource[] = ['camera', 'screen', 'music'];

export interface ProducerRef {
  kind: MediaKind;
  source: MediaSource;
}

@Injectable()
export class MediasoupService implements OnModuleInit {
  private readonly logger = new Logger(MediasoupService.name);
  private worker: Worker;
  private router: Router;

  // battle room state
  private transports = new Map<string, WebRtcTransport>();
  // producers keyed by `${peerId}_${kind}_${source}` -- a peer can have mic,
  // camera, screen video and screen audio up at the same time
  private producers = new Map<string, Producer>();
  // consumers keyed by `${consumerPeerId}_${producerPeerId}_${kind}_${source}`
  private consumers = new Map<string, Consumer>();

  async onModuleInit() {
    // The RTC range is configurable because the battle and the call now run as
    // two processes on one box, and two mediasoup workers cannot share ports.
    this.worker = await mediasoup.createWorker({
      logLevel: 'warn',
      rtcMinPort: Number(process.env.MEDIASOUP_RTC_MIN_PORT ?? 40000),
      rtcMaxPort: Number(process.env.MEDIASOUP_RTC_MAX_PORT ?? 49999),
    });
    this.worker.on('died', () => {
      this.logger.error('mediasoup Worker died, exiting...');
      process.exit(1);
    });

    this.router = await this.worker.createRouter({
      mediaCodecs: [
        {
          kind: 'audio',
          mimeType: 'audio/opus',
          clockRate: 48000,
          channels: 2,
        },
        {
          kind: 'video',
          mimeType: 'video/VP8',
          clockRate: 90000,
          parameters: { 'x-google-start-bitrate': 1000 },
        },
      ],
    });
    this.logger.log('mediasoup Worker + Router ready');
  }

  getRouterRtpCapabilities(): RtpCapabilities {
    return this.router.rtpCapabilities;
  }

  private listenInfos() {
    const ip = process.env.MEDIASOUP_LISTEN_IP ?? '0.0.0.0';
    const announcedAddress = process.env.MEDIASOUP_ANNOUNCED_IP ?? '127.0.0.1';
    // Both UDP and TCP entries so the TCP fallback (enableTcp) actually has a
    // listener to bind to for clients stuck behind UDP-blocking networks.
    return [
      { protocol: 'udp' as const, ip, announcedAddress },
      { protocol: 'tcp' as const, ip, announcedAddress },
    ];
  }

  private async createTransport(peerId: string, direction: 'send' | 'recv') {
    const transport = await this.router.createWebRtcTransport({
      listenInfos: this.listenInfos(),
      enableUdp: true,
      enableTcp: true,
      preferUdp: true,
    });

    this.transports.set(`${peerId}_${direction}`, transport);

    return {
      id: transport.id,
      iceParameters: transport.iceParameters,
      iceCandidates: transport.iceCandidates,
      dtlsParameters: transport.dtlsParameters,
    };
  }

  async createWebRtcTransport(peerId: string) {
    return this.createTransport(peerId, 'send');
  }

  async createRecvTransport(peerId: string) {
    return this.createTransport(peerId, 'recv');
  }

  async connectTransport(peerId: string, direction: 'send' | 'recv', dtlsParameters: DtlsParameters) {
    const transport = this.transports.get(`${peerId}_${direction}`);
    if (!transport) throw new Error('Transport not found');
    await transport.connect({ dtlsParameters });
  }

  async produce(
    peerId: string,
    kind: MediaKind,
    rtpParameters: RtpParameters,
    source: MediaSource = 'camera',
  ): Promise<string> {
    const transport = this.transports.get(`${peerId}_send`);
    if (!transport) throw new Error('Send transport not found');
    const producer = await transport.produce({ kind, rtpParameters });
    // Replacing a stream of the same kind+source (re-sharing a screen, or a
    // reconnect that re-produces) must not orphan the previous producer.
    const key = `${peerId}_${kind}_${source}`;
    this.producers.get(key)?.close();
    this.producers.set(key, producer);
    return producer.id;
  }

  /** Stop one stream without touching the rest (e.g. "stop sharing"). */
  closeProducer(peerId: string, kind: MediaKind, source: MediaSource): boolean {
    const key = `${peerId}_${kind}_${source}`;
    const producer = this.producers.get(key);
    if (!producer) return false;
    producer.close();
    this.producers.delete(key);

    // Consumers of a closed producer are dead weight; drop them so the map
    // does not leak one per share.
    for (const [ckey, consumer] of this.consumers) {
      if (ckey.endsWith(`_${peerId}_${kind}_${source}`)) {
        consumer.close();
        this.consumers.delete(ckey);
      }
    }
    return true;
  }

  async consume(
    consumerPeerId: string,
    producerPeerId: string,
    kind: MediaKind,
    rtpCapabilities: RtpCapabilities,
    source: MediaSource = 'camera',
  ): Promise<{
    id: string;
    producerId: string;
    kind: string;
    rtpParameters: any;
  }> {
    const producer = this.producers.get(`${producerPeerId}_${kind}_${source}`);
    if (!producer) throw new Error('Producer not found');
    if (!this.router.canConsume({ producerId: producer.id, rtpCapabilities })) {
      throw new Error('Cannot consume');
    }
    const transport = this.transports.get(`${consumerPeerId}_recv`);
    if (!transport) throw new Error('Recv transport not found');

    const consumer = await transport.consume({
      producerId: producer.id,
      rtpCapabilities,
      paused: false,
    });
    const ckey = `${consumerPeerId}_${producerPeerId}_${kind}_${source}`;
    this.consumers.get(ckey)?.close();
    this.consumers.set(ckey, consumer);

    return {
      id: consumer.id,
      producerId: producer.id,
      kind: consumer.kind,
      rtpParameters: consumer.rtpParameters,
    };
  }

  /** Which kinds this peer is already producing (for late joiners). */
  producerKinds(peerId: string): MediaKind[] {
    const kinds: MediaKind[] = [];
    for (const kind of ['audio', 'video'] as MediaKind[]) {
      if (this.producers.has(`${peerId}_${kind}_camera`)) kinds.push(kind);
    }
    return kinds;
  }

  /**
   * Every stream this peer has up, camera and screen alike -- what a late
   * joiner has to be told about so it does not sit on a black screen.
   */
  producerList(peerId: string): ProducerRef[] {
    const refs: ProducerRef[] = [];
    for (const kind of ['audio', 'video'] as MediaKind[]) {
      for (const source of MEDIA_SOURCES) {
        if (this.producers.has(`${peerId}_${kind}_${source}`)) refs.push({ kind, source });
      }
    }
    return refs;
  }

  cleanup(peerId: string) {
    // Close this peer's producers (audio + video).
    for (const [key, producer] of this.producers) {
      if (key.startsWith(`${peerId}_`)) {
        producer.close();
        this.producers.delete(key);
      }
    }

    // Close every consumer that involves this peer -- both the ones it owns
    // (`${peerId}_...`) and the ones others hold on its producers
    // (`..._${peerId}_audio` / `..._${peerId}_video`). Otherwise the consumers
    // map leaks a Consumer per battle forever.
    for (const [key, consumer] of this.consumers) {
      if (key.startsWith(`${peerId}_`) || key.includes(`_${peerId}_`)) {
        consumer.close();
        this.consumers.delete(key);
      }
    }

    this.transports.get(`${peerId}_send`)?.close();
    this.transports.delete(`${peerId}_send`);
    this.transports.get(`${peerId}_recv`)?.close();
    this.transports.delete(`${peerId}_recv`);
  }
}
