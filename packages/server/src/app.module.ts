import { Module } from '@nestjs/common';
import { MediasoupModule } from './mediasoup/mediasoup.module';
import { CallModule } from './call/call.module';

/**
 * The call app on its own. No Postgres, no Redis, no matchmaking: a room is a
 * path in the URL and all the state a call needs lives in the gateway for as
 * long as the call does. That is the whole reason this is a separate service
 * from the battle it grew out of.
 */
@Module({
  imports: [MediasoupModule, CallModule],
})
export class AppModule {}
