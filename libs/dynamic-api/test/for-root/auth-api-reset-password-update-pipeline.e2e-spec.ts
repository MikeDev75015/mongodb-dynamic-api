import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import mongoose, { Connection } from 'mongoose';
import { DynamicApiModule } from '../../src';
import { BcryptService } from '../../src/services/bcrypt/bcrypt.service';
import { closeTestingApp, server } from '../e2e.setup';
import 'dotenv/config';
import { getModelFromEntity } from '../utils';
import { createResetPasswordUserEntity, initModule } from '../shared';

/**
 * E2E — `updateUserByEmail` accepts an aggregation pipeline. Mongoose 9 rejects pipeline updates
 * unless `updatePipeline: true` is set; the reset-password callback method sets it itself.
 */
describe('DynamicApiModule forRoot - resetPassword updateUserByEmail with a pipeline update (e2e)', () => {
  const User = createResetPasswordUserEntity();
  type User = InstanceType<typeof User>;

  let model: mongoose.Model<User>;

  beforeEach(async () => {
    DynamicApiModule.state['resetState']();

    const fixtures = async (_: Connection) => {
      model = await getModelFromEntity(User);
      await model.insertMany([
        { email: 'user@test.co', password: await new BcryptService().hashPassword('user'), isVerified: true },
      ]);
    };

    await initModule({
      useAuth: {
        userEntity: User,
        resetPassword: {
          emailField: 'email',
          expirationInMinutes: 1,
          resetPasswordCallback: async (
            { resetPasswordToken }: { resetPasswordToken: string; email: string },
            { updateUserByEmail },
          ) => {
            await updateUserByEmail([
              { $set: { resetPasswordToken: { $concat: ['$email', ':', { $literal: resetPasswordToken }] } } },
            ]);
          },
        },
      },
    }, fixtures);
  });

  afterEach(async () => {
    await closeTestingApp(mongoose.connections);
  });

  it('should apply the pipeline update to the user matching the email', async () => {
    const { status } = await server.post('/auth/reset-password', { email: 'user@test.co' });

    const updated = await model.findOne({ email: 'user@test.co' }).lean().exec() as User;

    expect(status).toBe(204);
    expect(updated.resetPasswordToken).toMatch(/^user@test\.co:.+/);
  });
});
