import { Module } from '@nestjs/common';
import { MediasoupModule } from '../mediasoup/mediasoup.module';
import { CallGateway } from './call.gateway';

@Module({
  imports: [MediasoupModule],
  providers: [CallGateway],
})
export class CallModule {}
