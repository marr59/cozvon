import { Module } from '@nestjs/common';
import { MediasoupModule } from './mediasoup/mediasoup.module';
import { CallModule } from './call/call.module';

/**
 * No database: a room is a path in the URL, and all the state a call needs
 * lives in the gateway for as long as the call does.
 */
@Module({
  imports: [MediasoupModule, CallModule],
})
export class AppModule {}
