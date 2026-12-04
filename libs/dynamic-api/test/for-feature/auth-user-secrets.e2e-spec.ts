import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Prop, Schema } from '@nestjs/mongoose';
import mongoose from 'mongoose';
import { BaseEntity, DynamicApiModule } from '../../src';
import { closeTestingApp, server } from '../e2e.setup';
import 'dotenv/config';
import { getModelFromEntity } from '../utils';
import { initApp } from '../shared';

describe('DynamicApiModule forFeature - auth user entity exposed through CRUD routes (e2e)', () => {
  @Schema({ collection: 'secret_users' })
  class SecretUserEntity extends BaseEntity {
    @Prop({ type: String, required: true })
    email: string;

    @Prop({ type: String, required: true })
    password: string;

    @Prop({ type: String })
    refreshTokenHash?: string;

    @Prop({ type: String })
    name?: string;
  }

  let accessToken: string;
  let userId: string;

  beforeEach(() => {
    DynamicApiModule.state['resetState']();
  });

  afterEach(async () => {
    await closeTestingApp(mongoose.connections);
  });

  beforeEach(async () => {
    await initApp(
      {
        entity: SecretUserEntity,
        controllerOptions: { path: 'users' },
        routes: [{ type: 'GetMany' }, { type: 'GetOne' }, { type: 'UpdateOne' }],
      },
      {
        useAuth: {
          userEntity: SecretUserEntity,
          refreshToken: { refreshTokenField: 'refreshTokenHash' },
        },
      },
    );

    const { body } = await server.post('/auth/register', { email: 'secret@test.co', password: 'secret-password' });
    accessToken = body.accessToken;
    const model = await getModelFromEntity(SecretUserEntity);
    const stored = await model.findOne({ email: 'secret@test.co' }).lean().exec();
    userId = (stored._id as { toString(): string }).toString();

    // Sanity: the secrets really are in the database.
    expect(stored.password).toEqual(expect.any(String));
    expect(stored.refreshTokenHash).toEqual(expect.any(String));
  });

  it('GET /users should not return the password hash nor the refresh token record', async () => {
    const { body, status } = await server.get('/users', { authToken: accessToken });

    expect(status).toBe(200);
    expect(body).toEqual([expect.objectContaining({ id: userId, email: 'secret@test.co' })]);
    expect(body[0]).not.toHaveProperty('password');
    expect(body[0]).not.toHaveProperty('refreshTokenHash');
  });

  it('GET /users/:id should not return them either', async () => {
    const { body, status } = await server.get(`/users/${userId}`, { authToken: accessToken });

    expect(status).toBe(200);
    expect(body).toEqual(expect.objectContaining({ id: userId, email: 'secret@test.co' }));
    expect(body).not.toHaveProperty('password');
    expect(body).not.toHaveProperty('refreshTokenHash');
  });

  it('PATCH /users/:id should not echo them in its response', async () => {
    const { body, status } = await server.patch(`/users/${userId}`, { name: 'Renamed' }, { authToken: accessToken });

    expect(status).toBe(200);
    expect(body).toEqual(expect.objectContaining({ id: userId, name: 'Renamed' }));
    expect(body).not.toHaveProperty('password');
    expect(body).not.toHaveProperty('refreshTokenHash');
  });

  it('should still let the account log in (the auth service keeps reading the hash)', async () => {
    const { status } = await server.post('/auth/login', { email: 'secret@test.co', password: 'secret-password' });

    expect(status).toBe(200);
  });
});
