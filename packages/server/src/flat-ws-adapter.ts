import { WsAdapter } from '@nestjs/platform-ws';
import { EMPTY } from 'rxjs';

/**
 * The client speaks a flat WS protocol: `{ type, ...fields }`. NestJS's default
 * WsAdapter routes inbound messages on `message.event` and injects
 * `message.data`, so with the stock adapter NO client->server message (ping,
 * queue_join, produce, consume, ...) ever reaches its @SubscribeMessage handler.
 *
 * This override routes on `message.type` and passes the whole flat message as
 * the @MessageBody() payload, matching the shape the handlers already read
 * (data.clientTs, data.direction, data.rtpParameters, ...).
 */
export class FlatWsAdapter extends WsAdapter {
  public bindMessageHandler(
    buffer: any,
    handlersMap: Map<string, any>,
    transform: (data: any) => any,
  ) {
    try {
      const message = JSON.parse(buffer.data);
      const messageHandler = handlersMap.get(message.type);
      if (!messageHandler) return EMPTY;
      const { callback } = messageHandler;
      return transform(callback(message, message.type));
    } catch {
      return EMPTY;
    }
  }
}
