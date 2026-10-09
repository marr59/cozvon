import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { FlatWsAdapter } from './flat-ws-adapter';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  app.useWebSocketAdapter(new FlatWsAdapter(app));
  app.enableCors({ origin: '*' });
  await app.listen(process.env.PORT ?? 3002);
  console.log(`Call server running on port ${process.env.PORT ?? 3002}`);
}
bootstrap();
