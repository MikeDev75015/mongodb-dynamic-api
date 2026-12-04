import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { INestApplication } from '@nestjs/common';
import mongoose, { Connection } from 'mongoose';
import { DynamicApiModule } from '../../src';
import { BcryptService } from '../../src/services/bcrypt/bcrypt.service';
import { SocketAdapter } from '../../src/adapters/socket-adapter';
import { closeTestingApp, handleSocketException, handleSocketResponse, server } from '../e2e.setup';
import 'dotenv/config';
import { getModelFromEntity } from '../utils';
import { createLoginUserEntity, initModule, LOGIN_ADMIN, LOGIN_USER } from '../shared';

/**
 * No validation is configured here on purpose (no `validationPipeOptions`, no
 * `enableDynamicAPIValidation`): the auth routes must stay safe on their own.
 */
describe('DynamicApiModule forRoot - auth routes without a validation pipe (e2e)', () => {
  const User = createLoginUserEntity();
  type User = InstanceType<typeof User>;

  const admin = LOGIN_ADMIN;
  const user = LOGIN_USER;
  const bcryptService = new BcryptService();

  let model: mongoose.Model<User>;

  const loginAsUser = async (): Promise<string> => {
    const { body } = await server.post('/auth/login', { username: user.username, pass: user.pass });
    return body.accessToken;
  };

  beforeEach(() => {
    DynamicApiModule.state['resetState']();
  });

  afterEach(async () => {
    await closeTestingApp(mongoose.connections);
  });

  beforeEach(async () => {
    const fixtures = async (_: Connection) => {
      model = await getModelFromEntity(User);
      await model.insertMany([
        { ...admin, pass: await bcryptService.hashPassword(admin.pass) },
        { ...user, pass: await bcryptService.hashPassword(user.pass) },
      ]);
    };

    await initModule(
      {
        useAuth: {
          userEntity: User,
          login: { loginField: 'username', passwordField: 'pass', additionalFields: ['role'] },
          updateAccount: { additionalFieldsToExclude: ['role'] },
        },
        webSocket: true,
      },
      fixtures,
      async (_: INestApplication) => {
        _.useWebSocketAdapter(new SocketAdapter(_));
      },
    );
  });

  describe('register', () => {
    it('should not persist a body field that register.additionalFields does not declare (HTTP)', async () => {
      const { status } = await server.post(
        '/auth/register',
        { username: 'mallory', pass: 'mallory-pass', role: 'admin', isVerified: true },
      );

      expect(status).toBe(201);
      const created = await model.findOne({ username: 'mallory' }).lean().exec();
      expect(created).toEqual(expect.objectContaining({ role: 'user', isVerified: false }));
    });

    it('should not persist a body field that register.additionalFields does not declare (WS)', async () => {
      const { accessToken } = await server.emit(
        'auth-register',
        { username: 'mallory', pass: 'mallory-pass', role: 'admin', isVerified: true },
      );

      expect(accessToken).toEqual(expect.any(String));
      const created = await model.findOne({ username: 'mallory' }).lean().exec();
      expect(created).toEqual(expect.objectContaining({ role: 'user', isVerified: false }));
    });
  });

  describe('update account', () => {
    it('should ignore the login, password and excluded fields while applying the others', async () => {
      const accessToken = await loginAsUser();

      const { status } = await server.patch(
        '/auth/account',
        { username: 'renamed', pass: 'plain-text', role: 'admin', isVerified: true },
        { authToken: accessToken },
      );

      expect(status).toBe(200);
      const updated = await model.findOne({ username: user.username }).lean().exec();
      expect(updated).toEqual(expect.objectContaining({ role: 'user', isVerified: true }));
      await expect(bcryptService.comparePassword(user.pass, updated.pass)).resolves.toBe(true);
    });
  });

  describe('login', () => {
    it.each([
      ['$ne', { $ne: null }],
      ['$regex', { $regex: '^adm' }],
    ])('should refuse a %s operator as login field (HTTP)', async (_, username) => {
      const { status } = await server.post('/auth/login', { username, pass: admin.pass });

      expect(status).toBe(401);
    });

    it.each([
      ['$ne', { $ne: null }],
      ['$regex', { $regex: '^adm' }],
    ])('should refuse a %s operator as login field (WS)', async (_, username) => {
      await server.emit('auth-login', { username, pass: admin.pass });

      expect(handleSocketException).toHaveBeenCalledWith({ message: 'Unauthorized' });
      expect(handleSocketResponse).not.toHaveBeenCalled();
    });

    it('should not mint tokens for an authenticated socket that sends no credentials (WS)', async () => {
      const accessToken = await loginAsUser();

      await server.emit('auth-login', {}, { accessToken });

      expect(handleSocketException).toHaveBeenCalledWith({ message: 'Unauthorized' });
      expect(handleSocketResponse).not.toHaveBeenCalled();
    });
  });
});
