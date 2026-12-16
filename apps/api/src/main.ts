import 'reflect-metadata';
import 'dotenv/config';
import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import { Logger } from 'nestjs-pino';
import { AppModule } from './app.module';
import { validateEnv } from './common/env';

async function bootstrap() {
  // AUTH-20: refuse to boot with missing/weak secrets, a missing
  // DATABASE_URL, or a non-numeric PORT — naming each bad variable.
  const { port } = validateEnv();

  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    rawBody: true,
    bufferLogs: true,
  });
  app.useLogger(app.get(Logger));
  app.setGlobalPrefix('api/v1');

  // RATE-06: behind Render/a proxy, req.ip must be the real client IP or
  // every user shares one throttle bucket. TRUST_PROXY: number of proxy hops
  // (default 1), or 'false' to disable for direct local runs.
  const trustProxy = process.env.TRUST_PROXY;
  if (trustProxy === 'false') app.set('trust proxy', false);
  else app.set('trust proxy', trustProxy ? Number(trustProxy) || 1 : 1);

  // Canonical CORS origins: configured client + both local spellings.
  const clientUrl = (process.env.CLIENT_URL || 'http://localhost:3000').replace(/\/+$/, '');
  const origins = [...new Set([clientUrl, 'http://localhost:3000', 'http://127.0.0.1:3000'])];
  app.enableCors({
    origin: origins,
    credentials: true,
    exposedHeaders: ['Content-Disposition'],
  });
  app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
  app.use(cookieParser());
  // Body size limits (uploads go through multer with their own cap).
  app.useBodyParser('json', { limit: '1mb' });
  app.useBodyParser('urlencoded', { limit: '1mb', extended: true });
  // Uploads are NOT served statically: GET /api/v1/uploads/:file requires a
  // signed token or an authenticated institute member (UPL-06).
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: false },
    }),
  );

  // PUB-06: API docs are not public in production. Set SWAGGER_ENABLED=true
  // only on a protected/internal deployment if docs are really needed there.
  const swaggerEnabled =
    process.env.NODE_ENV !== 'production' || process.env.SWAGGER_ENABLED === 'true';
  if (swaggerEnabled) {
    const config = new DocumentBuilder()
      .setTitle('Coaching Institute Management + LMS API')
      .setDescription('Multi-tenant coaching institute SaaS. Send Authorization: Bearer <token> and X-Institute-Id: <instituteId> for institute-scoped routes.')
      .setVersion('1.0')
      .addBearerAuth()
      .addApiKey({ type: 'apiKey', name: 'X-Institute-Id', in: 'header' }, 'institute')
      .build();
    SwaggerModule.setup('api/docs', app, SwaggerModule.createDocument(app, config));
  }

  // Health outside the /api/v1 prefix as well.
  const server = app.getHttpAdapter().getInstance();
  server.get('/health', (_req: any, res: any) =>
    res.json({ status: 'ok', service: 'coaching-api', time: new Date().toISOString() }),
  );

  await app.listen(port);
  console.log(
    `API listening on http://localhost:${port}/api/v1${swaggerEnabled ? ' (docs: /api/docs)' : ''}`,
  );
}
void bootstrap();
