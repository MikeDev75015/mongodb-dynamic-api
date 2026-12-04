import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerModule } from '@nestjs/throttler';
import mongoose from 'mongoose';
import { DynamicApiModule } from '../../src';
import { SocketAdapter } from '../../src/adapters/socket-adapter';
import { closeTestingApp, createTestingApp, handleSocketException, server } from '../e2e.setup';
import 'dotenv/config';
import { createBasicUserEntity, TEST_JWT_SECRETS } from '../shared';

describe('DynamicApiModule forRoot - Websockets auth rate limiting (e2e)', () => {
  const uri = process.env.MONGO_DB_URL;
  const UserEntity = createBasicUserEntity();

  beforeEach(() => {
    DynamicApiModule.state['resetState']();
  });

  afterEach(async () => {
    await closeTestingApp(mongoose.connections);
  });

  beforeEach(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        ThrottlerModule.forRoot([{ ttl: 60000, limit: 100 }]),
        DynamicApiModule.forRoot(uri, {
          useAuth: {
            userEntity: UserEntity,
            jwt: TEST_JWT_SECRETS,
            login: { rateLimit: { limit: 2, ttl: 60000 } },
          },
          webSocket: true,
        }),
      ],
    }).compile();

    await createTestingApp(moduleRef, undefined, async (app: INestApplication) => {
      app.useWebSocketAdapter(new SocketAdapter(app));
    });
  });

  it('applies login.rateLimit to the auth-login event', async () => {
    const credentials = { email: 'ratelimit@test.co', password: 'test' };

    const first = await server.emit('auth-login', credentials);
    const second = await server.emit('auth-login', credentials);
    const third = await server.emit('auth-login', credentials);

    expect(first).toEqual({ message: 'Unauthorized' });
    expect(second).toEqual({ message: 'Unauthorized' });
    expect(third).toEqual({ message: 'Too Many Requests' });
    expect(handleSocketException).toHaveBeenCalledTimes(3);
  });

  it('does not limit an event whose route has no rateLimit', async () => {
    for (let call = 0; call < 4; call++) {
      const response = await server.emit('auth-register', { email: `user-${call}@test.co`, password: 'test' });

      expect(response).toEqual({ accessToken: expect.any(String), refreshToken: expect.any(String) });
    }
  });
});
