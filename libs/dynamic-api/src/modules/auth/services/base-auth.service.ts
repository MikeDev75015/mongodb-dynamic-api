import { BadRequestException, ForbiddenException, Type, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { createHash, randomInt, randomUUID } from 'node:crypto';
import { QueryFilter, Model, UpdateQuery, UpdateWithAggregationPipeline } from 'mongoose';
import { DynamicApiResetPasswordCallbackMethods, BeforeSaveCallback, AfterSaveCallback } from '../../../interfaces';
import { isTokenOfType } from '../../../helpers/auth-token.helper';
import {
  DEFAULT_MAX_REFRESH_SESSIONS,
  LEGACY_REFRESH_SESSION_ID,
  RefreshSessionStore,
} from '../../../helpers/refresh-session.store';
import { MongoDBDynamicApiLogger } from '../../../logger/mongo-dynamic-api.logger';
import { baseEntityKeysToExclude, getProtectedFieldKeys } from '../../../mixins/entity-body.mixin';
import { BaseEntity } from '../../../models';
import { BaseService } from '../../../services/base/base.service';
import { BcryptService } from '../../../services/bcrypt/bcrypt.service';
import { DynamicApiModule } from '../../../dynamic-api.module';
import { OtpCode } from '../models/otp-code.model';
import { DynamicApiResetPasswordOptions, PasswordlessOptions, UpdatePasswordOptions } from '../interfaces';

/** Internal record stored in `refreshTokenField` (JSON-encoded). */
interface RefreshTokenRecord {
  /** bcrypt hash of the current valid jti. */
  currentHash: string;
  /** bcrypt hash of the previous jti — kept for grace-window reuse detection. */
  previousHash?: string;
  /** Epoch ms when the last rotation occurred — used to enforce `reuseWindowMs`. */
  rotatedAt?: number;
  /** Token pair cached at rotation time — returned on grace-window hits (idempotency). */
  cachedTokens?: {
    accessToken: string;
    refreshToken: string;
  };
}

/** Claims read from an incoming refresh token. */
interface IncomingRefreshClaims {
  jti?: string;
  /** Session id — only signed when `multiSession` is on. */
  sid?: string;
}

/** Claims of a reset-password token. */
interface ResetPasswordTokenPayload {
  email?: string;
  typ?: unknown;
  /** Fingerprint of the password hash the token was issued for — see `passwordFingerprint`. */
  pwd?: string;
}

/** Failed `verifyOtpCode` attempts allowed per issued code when `passwordless.maxAttempts` is unset. */
const DEFAULT_OTP_MAX_ATTEMPTS = 5;

export abstract class BaseAuthService<Entity extends BaseEntity> extends BaseService<Entity> {
  protected entity: Type<Entity>;
  protected loginField = 'email' as keyof Entity;
  protected passwordField = 'password' as keyof Entity;
  protected additionalRequestFields: (keyof Entity)[] = [];
  protected beforeRegisterCallback: BeforeSaveCallback<Entity>;
  protected registerCallback: AfterSaveCallback<Entity> | undefined;
  protected beforeUpdateAccountCallback: BeforeSaveCallback<Entity>;
  protected updateAccountCallback: AfterSaveCallback<Entity> | undefined;
  protected loginCallback: AfterSaveCallback<Entity> | undefined;
  protected getAccountCallback: AfterSaveCallback<Entity> | undefined;
  protected resetPasswordOptions: DynamicApiResetPasswordOptions<Entity> | undefined;
  protected refreshTokenField: keyof Entity | undefined;
  protected passwordlessOptions: PasswordlessOptions<Entity> | undefined;
  /** Options of `PATCH /auth/account/password` — the route only exists when they are set. */
  protected updatePasswordOptions: UpdatePasswordOptions<Entity> | undefined;
  /** `password.minLength` — enforced on register, change-password and account/password when set. */
  protected passwordMinLength: number | undefined;

  /**
   * Body properties `register` accepts besides the login and password fields — the names declared
   * in `register.additionalFields`. Anything else is dropped before the document is created, so a
   * client can never set a field (role, flags…) the app did not open, even without a validation pipe.
   */
  protected registerBodyFields: (keyof Entity)[] = [];

  /** `updateAccount.additionalFieldsToExclude` — dropped from the update body, with or without a validation pipe. */
  protected updateAccountExcludedFields: (keyof Entity)[] = [];

  /** `passwordless.maxAttempts` — wrong codes accepted before an issued OTP is locked. */
  protected otpMaxAttempts = DEFAULT_OTP_MAX_ATTEMPTS;

  /** refreshTokenOnUpdate */
  protected refreshTokenOnUpdate = false;

  /**
   * When false, the stored hash is NOT rotated on each refresh call.
   * Enables persistent-token mode: same token valid until logout/revocation.
   * Default: true.
   */
  protected rotate = true;

  /**
   * Grace-window in milliseconds.
   * Within this window after a rotation, the superseded (previous) jti is still accepted
   * and returns the cached token pair, preventing false-positive 401s on concurrent bursts.
   * Default: 0 (disabled).
   */
  protected reuseWindowMs = 0;

  /**
   * One refresh session per device (`sid` claim) instead of one per user — see
   * `DynamicApiRefreshTokenOptions.multiSession`. Default: false.
   */
  protected multiSession = false;

  /** Max sessions per user when `multiSession` is on (LRU eviction beyond). Default: 10. */
  protected maxSessions = DEFAULT_MAX_REFRESH_SESSIONS;

  /** Revoke a session when one of its superseded tokens is replayed outside the grace window. */
  protected revokeSessionOnReuse = false;

  /** Revoke every refresh session on `changePassword` / `updatePassword`. */
  protected revokeSessionsOnPasswordChange = true;

  /** The auth service hands full user documents to its callbacks, credentials included. */
  protected readonly keepsAuthSecrets = true;

  /** Hash of a discarded random value, computed once — see `getTimingSafeHash`. */
  private timingSafeHash: Promise<string> | undefined;

  /** Hash compared against when the login matches no account (or the account has no password). */
  private getTimingSafeHash(): Promise<string> {
    this.timingSafeHash ??= this.bcryptService.hashPassword(randomUUID());

    return this.timingSafeHash;
  }

  private resetPasswordCallbackMethods: DynamicApiResetPasswordCallbackMethods<Entity> | undefined;

  private readonly logger = new MongoDBDynamicApiLogger('AuthService');

  protected constructor(
    protected readonly model: Model<Entity>,
    protected readonly jwtService: JwtService,
    protected readonly bcryptService: BcryptService,
    protected readonly otpModel?: Model<OtpCode>,
  ) {
    super(model);
  }

  protected async validateUser(login: string, pass: string): Promise<Entity> {
    this.logger.debug('Validating user', { login, pass: !!pass });
    this.verifyArguments(login, pass);

    // Credentials must be plain strings: an object would reach the query as a MongoDB operator
    // (`{ $ne: null }`, `{ $regex: … }`) and match an account the caller never named.
    if (typeof login !== 'string' || typeof pass !== 'string') {
      return null;
    }

    // @ts-ignore
    const user = await this.model.findOne({ [this.loginField]: login }).lean<Entity>().exec();

    // Unknown login: still pay for one bcrypt comparison, so the response time does not tell an
    // existing account from a missing one.
    const isPasswordValid = await this.bcryptService.comparePassword(
      pass,
      (user?.[this.passwordField] as string | undefined) || await this.getTimingSafeHash(),
    );

    if (!user || !isPasswordValid) {
      return null;
    }

    return { ...user, id: user._id.toString() };
  }

  protected async login(user: Entity, fromMember = false) {
    this.logger.debug('Logging in user', { userId: user?.id, fromMember });
    this.verifyArguments(user);

    if (!fromMember && !!this.loginCallback) {
      const fullUser = await this.model.findOne({ _id: user.id }).lean<Entity>().exec();
      const instance = this.buildInstance(fullUser);
      await this.loginCallback(instance, this.callbackMethods);
    }

    const fieldsToBuild = [
      '_id' as keyof Entity,
      'id' as keyof Entity,
      this.loginField,
      ...this.additionalRequestFields,
    ];

    const sid = this.isMultiSession() ? randomUUID() : undefined;
    const payload: object = { ...this.buildUserFields(user, fieldsToBuild), ...(sid ? { sid } : {}) };

    const accessToken = this.jwtService.sign({ ...payload, typ: 'access' });
    const refreshToken = this.buildRefreshToken(payload);

    if (sid && (user._id || user.id)) {
      // Adds a session next to the other devices' ones instead of overwriting them.
      await this.refreshSessionStore().createSession(user._id || user.id, sid, refreshToken);
    } else if (this.refreshTokenField && (user._id || user.id)) {
      const decodedRefresh = this.jwtService.decode(refreshToken);
      const jti: string = decodedRefresh && typeof decodedRefresh !== 'string' ? decodedRefresh['jti'] : '';
      const hashedRefreshToken = await this.bcryptService.hashPassword(jti);
      const record: RefreshTokenRecord = { currentHash: hashedRefreshToken };
      await this.model.updateOne(
        { _id: user._id || user.id },
        { $set: { [this.refreshTokenField]: JSON.stringify(record) } } as UpdateQuery<Entity>,
      ).exec();
    }

    return { accessToken, refreshToken };
  }

  protected async register(userToCreate: Partial<Entity>) {
    this.logger.debug('Registering user', { fields: Object.keys(userToCreate ?? {}) });
    this.verifyArguments(userToCreate);
    userToCreate = this.pickRegisterFields(userToCreate);
    this.checkFieldsValidity(userToCreate);

    try {
      // @ts-ignore
      const hashedPassword = await this.bcryptService.hashPassword(userToCreate[this.passwordField]);

      if (this.beforeRegisterCallback) {
        userToCreate =
          await this.beforeRegisterCallback(userToCreate as Entity, { hashedPassword }, this.callbackMethods);
      }

      const created = await this.model.create({ ...userToCreate, [this.passwordField]: hashedPassword });

      if (this.registerCallback) {
        const user = await this.model.findOne({ _id: created._id }).lean<Entity>().exec();
        const instance = this.buildInstance(user);
        await this.registerCallback(instance, this.callbackMethods);
      }

      const user = await this.model.findOne({ _id: created._id }).lean<Entity>().exec();

      return this.login(user, true);
    } catch (error) {
      this.handleDuplicateKeyError(error, false);
      this.handleMongoErrors(error);
    }
  }

  protected async getAccount({ id }: Entity): Promise<Entity> {
    this.logger.debug('Getting account', { userId: id });
    this.verifyArguments(id);

    const user = (await this.model.findOne({ _id: id }).lean<Entity>().exec());

    if (this.getAccountCallback) {
      const instance = this.buildInstance(user);
      await this.getAccountCallback(instance, this.callbackMethods);
    }

    const fieldsToBuild = [
      '_id' as keyof Entity,
      this.loginField,
      ...this.additionalRequestFields,
    ];

    return this.buildUserFields(user, fieldsToBuild);
  }

  protected async updateAccount(user: Entity, update: Partial<Entity>): Promise<Entity | import('../interfaces').LoginResponse> {
    const { id } = user;
    this.logger.debug('Updating account', { userId: id, fields: Object.keys(update ?? {}) });
    this.verifyArguments(id, update);
    update = this.stripUpdateAccountFields(update, !!this.beforeUpdateAccountCallback);

    if (this.beforeUpdateAccountCallback) {
      const user = await this.model.findOne({ _id: id }).lean<Entity>().exec();
      update =
        await this.beforeUpdateAccountCallback({ ...user, id: user._id.toString() }, { update }, this.callbackMethods);
    }

    // Goes through BaseService.updateOneDocument (not a raw this.model.updateOne) specifically
    // so any @DerivedField({ on: 'save' }) declared on Entity gets auto-recomputed after this
    // write, same as every other out-of-native-pipeline write CallbackMethods exposes
    // (updateOneDocument/rawUpdateOneDocument) — updateAccount used to bypass that entirely,
    // leaving derived fields stale after a profile update.
    try {
      await this.updateOneDocument(
        this.entity,
        { _id: id } as QueryFilter<Entity>,
        // @ts-ignore
        { $set: update },
      );
    } catch (error) {
      // Same conversion as register: a unique index hit (E11000, e.g. an email already taken by
      // another account) is a 409, not a 500; CastError/ValidationError map to 404/400.
      this.handleDuplicateKeyError(error, false);
      this.handleMongoErrors(error);
    }

    if (this.updateAccountCallback) {
      const fullUser = (await this.model.findOne({ _id: id }).lean<Entity>().exec());
      const instance = this.buildInstance(fullUser);
      await this.updateAccountCallback(instance, this.callbackMethods);
    }

    if (this.refreshTokenOnUpdate) {
      const updatedUser = await this.model.findOne({ _id: id }).lean<Entity>().exec();
      const freshUser = { ...updatedUser, id: (updatedUser._id as { toString(): string }).toString() };
      const sid = this.sessionIdOf(user);

      if (this.isMultiSession() && sid) {
        // Rotate the caller's own session only: login() would open an extra session instead.
        return this.reissueSession(freshUser, sid);
      }

      return this.login(freshUser, true);
    }

    return this.getAccount({ id } as Entity);
  }

  protected async resetPassword(email: string) {
    this.logger.debug('Resetting password', { email });
    this.verifyArguments(email);
    this.assertStrings(email);

    if (!this.resetPasswordOptions) {
      return;
    }

    this.resetPasswordCallbackMethods = {
      findUserByEmail: async () => {
        // @ts-ignore
        const user = await this.model.findOne({ [this.resetPasswordOptions.emailField]: email })
        .lean<Entity>()
        .exec();

        if (!user) {
          return;
        }

        return this.buildInstance(user);
      },
      updateUserByEmail: async (update: UpdateQuery<Entity> | UpdateWithAggregationPipeline) => {
        const user = await this.model.findOneAndUpdate(
          // @ts-ignore
          { [this.resetPasswordOptions.emailField]: email },
          update,
          { returnDocument: 'after', ...(Array.isArray(update) ? { updatePipeline: true } : {}) },
        ).lean<Entity>().exec();

        if (!user) {
          return;
        }

        return this.buildInstance(user);
      },
    };

    const { resetPasswordCallback, expirationInMinutes, emailField } = this.resetPasswordOptions;
    // @ts-ignore
    const user = await this.model.findOne({ [emailField]: email }).lean<Entity>().exec();

    const resetPasswordToken = this.jwtService.sign(
      { email, typ: 'reset', pwd: this.passwordFingerprint(user) },
      { expiresIn: expirationInMinutes * 60 },
    );

    await resetPasswordCallback({ resetPasswordToken, email }, this.resetPasswordCallbackMethods);
  }

  protected async changePassword(resetPasswordToken: string, newPassword: string) {
    this.logger.debug('Changing password', { resetPasswordToken: !!resetPasswordToken, newPassword: !!newPassword });
    this.verifyArguments(resetPasswordToken, newPassword);
    this.assertStrings(resetPasswordToken, newPassword);
    this.assertPasswordMinLength(newPassword, 'newPassword');

    const invalidTokenMessage = 'Invalid reset password token. Please redo the reset password process.';
    let payload: ResetPasswordTokenPayload;

    try {
      // verify, not decode: the signature and expiry must be checked, or anyone could forge a
      // token for any email.
      payload = await this.jwtService.verifyAsync<ResetPasswordTokenPayload & object>(resetPasswordToken);
    } catch (error) {
      if ((error as Error)?.name === 'TokenExpiredError') {
        throw new UnauthorizedException('Time to reset password has expired. Please redo the reset password process.');
      }

      this.logger.warn('Invalid reset password token');
      throw new BadRequestException(invalidTokenMessage);
    }

    if (!payload?.email || !isTokenOfType(payload, 'reset')) {
      throw new BadRequestException(invalidTokenMessage);
    }

    let document: Entity | undefined;
    try {
      document = await this.findOneDocumentWithAbilityPredicate(
        undefined,
        // @ts-ignore
        { [this.resetPasswordOptions.emailField]: payload.email },
        this.resetPasswordOptions?.changePasswordAbilityPredicate,
      );
    } catch (error) {
      if (error.status === 403) {
        throw new ForbiddenException('You are not allowed to change your password.');
      }
      this.logger.warn('Invalid email, user not found');
    }

    if (!document) {
      return;
    }

    // Single use: the token is bound to the password hash it was issued for, so it stops working
    // as soon as the password changes (including through this very token).
    if (payload.pwd !== this.passwordFingerprint(document)) {
      throw new BadRequestException(invalidTokenMessage);
    }

    const userId = (document._id as { toString(): string }).toString();

    const hashedPassword = await this.bcryptService.hashPassword(newPassword);

    if (this.resetPasswordOptions?.beforeChangePasswordCallback) {
      const user = await this.model.findOne({ _id: userId }).lean<Entity>().exec();
      await this.resetPasswordOptions.beforeChangePasswordCallback(
        { ...user, id: user._id.toString() },
        { resetPasswordToken, newPassword, hashedPassword },
        this.callbackMethods,
      );
    }

    await this.model.updateOne(
      { _id: userId },
      // @ts-ignore
      {
        $set: {
          [this.passwordField]: hashedPassword,
          resetPasswordToken: null,
          ...(this.revokeSessionsOnPasswordChange && this.refreshTokenField ? { [this.refreshTokenField]: null } : {}),
        },
      },
    );

    if (this.resetPasswordOptions?.changePasswordCallback) {
      const user = await this.model.findOne({ _id: userId }).lean<Entity>().exec();
      await this.resetPasswordOptions.changePasswordCallback(
        { ...user, id: user._id.toString() },
        this.callbackMethods,
      );
    }
  }

  /**
   * Authenticated password change (`PATCH /auth/account/password`): verifies `currentPassword`
   * against the stored hash (same bcrypt check as `validateUser`, same 401 `Invalid credentials`
   * as login), applies `password.minLength`, then persists the hash of `newPassword`.
   * Honors `revokeSessionsOnPasswordChange` exactly like `changePassword`.
   */
  protected async updatePassword(user: Entity, currentPassword: string, newPassword: string): Promise<void> {
    this.logger.debug('Updating password', { userId: user?.id, currentPassword: !!currentPassword, newPassword: !!newPassword });
    this.verifyArguments(user, currentPassword, newPassword);
    this.assertPasswordMinLength(newPassword, 'newPassword');

    const storedUser = await this.model.findOne({ _id: user._id || user.id }).lean<Entity>().exec();
    const storedHash = storedUser?.[this.passwordField] as string | undefined;
    const isCurrentPasswordValid = storedHash
      ? await this.bcryptService.comparePassword(currentPassword, storedHash)
      : false;

    if (!isCurrentPasswordValid) {
      // Same message as a failed login: a wrong current password leaks nothing more than login does.
      throw new UnauthorizedException('Invalid credentials');
    }

    const userId = (storedUser._id as { toString(): string }).toString();
    const hashedPassword = await this.bcryptService.hashPassword(newPassword);

    if (this.updatePasswordOptions?.beforeSaveCallback) {
      await this.updatePasswordOptions.beforeSaveCallback(
        { ...storedUser, id: userId },
        { currentPassword, newPassword, hashedPassword },
        this.callbackMethods,
      );
    }

    await this.model.updateOne(
      { _id: userId },
      {
        $set: {
          [this.passwordField]: hashedPassword,
          ...(this.revokeSessionsOnPasswordChange && this.refreshTokenField ? { [this.refreshTokenField]: null } : {}),
        },
      } as UpdateQuery<Entity>,
    ).exec();

    if (this.updatePasswordOptions?.callback) {
      const updatedUser = await this.model.findOne({ _id: userId }).lean<Entity>().exec();
      await this.updatePasswordOptions.callback({ ...updatedUser, id: userId }, this.callbackMethods);
    }
  }

  protected async refreshToken(user: Entity, rawToken?: string) {
    this.logger.debug('Refreshing token', { userId: user?.id });
    this.verifyArguments(user);

    if (!this.refreshTokenField) {
      return this.buildTokenPair(user);
    }

    if (this.multiSession) {
      return this.refreshMultiSessionToken(user, rawToken);
    }

    const userId = user._id || user.id;
    const storedUser = await this.model.findOne({ _id: userId }).lean<Entity>().exec();
    const storedRaw = storedUser?.[this.refreshTokenField] as string | undefined;
    const incomingJti = this.extractIncomingClaims(rawToken).jti;

    if (!storedRaw || !incomingJti) {
      throw new UnauthorizedException('Invalid refresh token');
    }

    const record = this.parseRefreshTokenRecord(storedRaw);
    const isCurrentValid = await this.bcryptService.comparePassword(incomingJti, record.currentHash);

    if (!isCurrentValid) {
      return this.handleInvalidCurrentJti(incomingJti, record, userId);
    }

    // Rebuild the new access/refresh token claims (additionalRequestFields included) from
    // storedUser — the document just fetched above to validate rotation — instead of the
    // `user` argument, which is only the payload decoded from the OLD refresh token. Using
    // `user` here silently re-signs stale claims (e.g. isAdmin/isActive) forever, since a
    // refresh never re-reads the DB otherwise: a right flipped directly in DB stays invisible
    // to the API until a real logout/login, in either direction.
    const freshUserId = (storedUser._id as { toString(): string }).toString();
    const freshUser = { ...storedUser, id: freshUserId } as Entity;

    if (this.rotate === false) {
      // Persistent-token mode: validate only, no rotation.
      return this.buildTokenPair(freshUser);
    }

    return this.rotateCasOrThrow(userId, storedRaw, incomingJti, freshUser, record);
  }

  /**
   * Multi-session refresh: validates and rotates only the session of the incoming token (`sid`
   * claim, `'legacy'` when absent), leaving every other device's session untouched.
   * Claims are decoded from the raw token (not from `user`) so the socket path behaves the same.
   */
  private async refreshMultiSessionToken(user: Entity, rawToken?: string) {
    const { jti, sid } = this.extractIncomingClaims(rawToken);
    const userId = user._id || user.id;
    const storedUser = jti ? await this.model.findOne({ _id: userId }).lean<Entity>().exec() : null;

    if (!storedUser) {
      throw new UnauthorizedException('Invalid refresh token');
    }

    // Fresh claims from the DB, as in the single-session path below.
    const freshUser = { ...storedUser, id: (storedUser._id as { toString(): string }).toString() } as Entity;

    return this.refreshSessionStore().refreshSession(
      userId,
      { jti, sid },
      (newSid) => this.buildTokenPair(freshUser, newSid),
      this.rotate,
    );
  }

  /**
   * Rotates session `sid` of `user` in place (same `sid`, new `jti`) — the superseded token stays
   * usable within the grace window for the other tabs of the same device.
   */
  private async reissueSession(user: Entity, sid: string) {
    const pair = await this.buildTokenPair(user, sid);
    await this.refreshSessionStore().reissueSession(user.id, sid, pair);
    return pair;
  }

  /**
   * Extracts the `jti` and `sid` claims from a raw JWT string.
   * Each is `undefined` when `rawToken` is absent, not decodable, or does not carry it.
   */
  private extractIncomingClaims(rawToken?: string): IncomingRefreshClaims {
    const decoded = rawToken ? this.jwtService.decode(rawToken) : undefined;
    if (!decoded || typeof decoded === 'string') {
      return {};
    }
    return {
      jti: decoded['jti'] as string | undefined,
      sid: typeof decoded['sid'] === 'string' ? decoded['sid'] : undefined,
    };
  }

  private isMultiSession(): boolean {
    return this.multiSession && !!this.refreshTokenField;
  }

  /** `sid` claim carried by `user` (decoded from an access or refresh token), if any. */
  private sessionIdOf(user: Entity): string | undefined {
    const { sid } = user as Entity & { sid?: unknown };
    return typeof sid === 'string' ? sid : undefined;
  }

  private refreshSessionStore(): RefreshSessionStore<Entity> {
    return new RefreshSessionStore<Entity>(
      this.model,
      this.refreshTokenField,
      {
        maxSessions: this.maxSessions,
        reuseWindowMs: this.reuseWindowMs,
        revokeSessionOnReuse: this.revokeSessionOnReuse,
      },
      this.bcryptService,
    );
  }

  /**
   * Called when the incoming jti does NOT match `record.currentHash`.
   * Checks the grace window against `record.previousHash`; returns the cached pair
   * if still valid, otherwise throws `UnauthorizedException`.
   */
  private async handleInvalidCurrentJti(
    incomingJti: string,
    record: RefreshTokenRecord,
    userId: Entity['_id'] | string,
  ): Promise<{ accessToken: string; refreshToken: string }> {
    const cached = await this.checkGraceWindow(incomingJti, record);
    if (cached) {
      this.logger.debug('Refresh token reused within grace window — returning cached pair', { userId });
      return cached;
    }
    throw new UnauthorizedException('Invalid refresh token');
  }

  /**
   * Builds a new token pair and attempts an atomic compare-and-swap (CAS) rotation.
   * On a CAS miss (concurrent rotation), delegates to `handleCasMiss`.
   */
  private async rotateCasOrThrow(
    userId: Entity['_id'] | string,
    storedRaw: string,
    incomingJti: string,
    user: Entity,
    record: RefreshTokenRecord,
  ): Promise<{ accessToken: string; refreshToken: string }> {
    // Build new token pair and attempt atomic CAS rotation.
    const newPair = await this.buildTokenPair(user);
    const newRecord = await this.buildRotatedRecord(record, newPair);
    const newRecordJson = JSON.stringify(newRecord);

    // findOneAndUpdate acts as compare-and-swap: only updates if the stored value
    // still matches what we just read (prevents duplicate rotations under concurrency).
    const casResult = await this.model.findOneAndUpdate(
      // @ts-ignore — dynamic field key
      { _id: userId, [this.refreshTokenField]: storedRaw } as QueryFilter<Entity>,
      // @ts-ignore — dynamic field key
      { $set: { [this.refreshTokenField]: newRecordJson } },
      { returnDocument: 'before' },
    ).lean<Entity>().exec();

    if (!casResult) {
      return this.handleCasMiss(userId, incomingJti);
    }

    return newPair;
  }

  /**
   * Called when the CAS rotation missed (concurrent winner already rotated).
   * Re-reads the stored record and checks whether the winner's grace window covers
   * the incoming jti; returns the cached pair if so, otherwise throws.
   */
  private async handleCasMiss(
    userId: Entity['_id'] | string,
    incomingJti: string,
  ): Promise<{ accessToken: string; refreshToken: string }> {
    // CAS missed — a concurrent rotation already happened.
    // Re-read and check if the grace window of the winner covers this request.
    this.logger.debug('CAS miss on refresh rotation — checking grace window of winning rotation', { userId });
    const rereadUser = await this.model.findOne({ _id: userId }).lean<Entity>().exec();
    const rereadRaw = rereadUser?.[this.refreshTokenField] as string | undefined;

    if (rereadRaw) {
      const rereadRecord = this.parseRefreshTokenRecord(rereadRaw);
      const cached = await this.checkGraceWindow(incomingJti, rereadRecord);
      if (cached) {
        this.logger.debug('CAS miss covered by grace window — returning cached pair', { userId });
        return cached;
      }
    }

    throw new UnauthorizedException('Invalid refresh token');
  }


  protected async logout(user: Entity) {
    this.logger.debug('Logging out user', { userId: user.id });
    this.verifyArguments(user);

    if (!this.refreshTokenField) {
      this.logger.warn(
        'logout called without refreshTokenField configured. ' +
        'Server-side token revocation is not possible. ' +
        'To enable server-side revocation, add a field to your entity ' +
        'and configure refreshToken.refreshTokenField in your auth options.',
      );
      return;
    }

    if (this.multiSession) {
      // Only the caller's own session: the other devices stay logged in.
      await this.refreshSessionStore().revokeSession(user._id || user.id, this.sessionIdOf(user) ?? LEGACY_REFRESH_SESSION_ID);
      return;
    }

    await this.model.updateOne(
      { _id: user._id || user.id },
      { $set: { [this.refreshTokenField]: null } } as UpdateQuery<Entity>,
    ).exec();
  }

  /** Revokes every refresh session of `user` (all devices), whatever `multiSession` is. */
  protected async logoutAllSessions(user: Entity) {
    this.logger.debug('Logging out all sessions of user', { userId: user.id });
    this.verifyArguments(user);

    if (!this.refreshTokenField) {
      this.logger.warn('logoutAllSessions called without refreshTokenField configured — nothing to revoke.');
      return;
    }

    await this.refreshSessionStore().revokeAllSessions(user._id || user.id);
  }

  async sendOtpCode(identifier: string): Promise<void> {
    this.logger.debug('Sending OTP code', { identifier });
    this.verifyArguments(identifier);
    this.assertStrings(identifier);

    if (!this.passwordlessOptions) {
      return;
    }

    const { otpExpirationMinutes = 10, generateCode, sendCodeCallback } = this.passwordlessOptions;

    const code = generateCode ? generateCode() : String(randomInt(100000, 1000000));
    const hashedCode = await this.bcryptService.hashPassword(code);
    const expiresAt = new Date(Date.now() + otpExpirationMinutes * 60 * 1000);

    await this.otpModel.findOneAndUpdate(
      { identifier },
      // A new code starts with a clean attempt counter.
      { identifier, hashedCode, expiresAt, attempts: 0 },
      { upsert: true, returnDocument: 'after' },
    ).exec();

    await sendCodeCallback(identifier, code);
  }

  async verifyOtpCode(identifier: string, code: string): Promise<import('../interfaces').LoginResponse> {
    this.logger.debug('Verifying OTP code', { identifier });
    this.verifyArguments(identifier, code);
    this.assertStrings(identifier, code);

    // Counts the attempt atomically before the code is compared, so parallel guesses cannot
    // outrun the cap: once `otpMaxAttempts` is reached the code is dead until a new one is sent.
    // `$not $gte` (rather than `$lt`) keeps codes issued before the counter existed usable.
    const otpDoc = await this.otpModel.findOneAndUpdate(
      { identifier, expiresAt: { $gt: new Date() }, attempts: { $not: { $gte: this.otpMaxAttempts } } },
      { $inc: { attempts: 1 } },
    ).exec();

    if (!otpDoc) {
      throw new UnauthorizedException('OTP code has expired or does not exist. Please request a new one.');
    }

    const isCodeValid = await this.bcryptService.comparePassword(code, otpDoc.hashedCode);
    if (!isCodeValid) {
      throw new UnauthorizedException('Invalid OTP code.');
    }

    // @ts-ignore
    const user = await this.model.findOne({ [this.loginField]: identifier }).lean<Entity>().exec();

    if (!user) {
      throw new UnauthorizedException('User not found.');
    }

    await this.otpModel.deleteOne({ identifier }).exec();

    const userWithId = { ...user, id: user._id.toString() };

    if (this.passwordlessOptions?.callback) {
      const instance = this.buildInstance(user);
      await this.passwordlessOptions.callback(instance, this.callbackMethods);
    }

    return this.login(userWithId, true);
  }

  /**
   * Short, non-reversible fingerprint of `user`'s current password hash, embedded in reset-password
   * tokens so a token can only be used while that password is still in place.
   */
  private passwordFingerprint(user: Entity | undefined): string | undefined {
    const hash = user?.[this.passwordField] as string | undefined;

    if (!hash) {
      return undefined;
    }

    return createHash('sha256').update(hash).digest('base64url').slice(0, 22);
  }

  private buildRefreshToken(payload: object): string {
    const refreshSecret = DynamicApiModule.state.get<string | undefined>('jwtRefreshSecret');
    const refreshTokenExpiresIn = DynamicApiModule.state.get<string | number | undefined>('jwtRefreshTokenExpiresIn');

    // @ts-ignore
    return this.jwtService.sign(
      { ...payload, typ: 'refresh', jti: randomUUID() },
      {
        ...(refreshSecret ? { secret: refreshSecret } : {}),
        // @ts-ignore
        ...(refreshTokenExpiresIn ? { expiresIn: refreshTokenExpiresIn } : {}),
      },
    );
  }

  /**
   * Builds an `{ accessToken, refreshToken }` pair from the user's payload fields.
   * Pure: does NOT update the database.
   */
  private buildTokenPair(user: Entity, sid?: string): Promise<{ accessToken: string; refreshToken: string }> {
    const fieldsToBuild = [
      '_id' as keyof Entity,
      'id' as keyof Entity,
      this.loginField,
      ...this.additionalRequestFields,
    ];
    const payload: object = { ...this.buildUserFields(user, fieldsToBuild), ...(sid ? { sid } : {}) };
    const accessToken = this.jwtService.sign({ ...payload, typ: 'access' });
    const refreshToken = this.buildRefreshToken(payload);
    return Promise.resolve({ accessToken, refreshToken });
  }

  /**
   * Parses the value stored in `refreshTokenField`.
   * Supports both the legacy plain-bcrypt-hash format and the new JSON `RefreshTokenRecord` format.
   */
  private parseRefreshTokenRecord(storedRaw: string): RefreshTokenRecord {
    try {
      const parsed: unknown = JSON.parse(storedRaw);
      if (
        parsed !== null &&
        typeof parsed === 'object' &&
        'currentHash' in parsed &&
        typeof (parsed as RefreshTokenRecord).currentHash === 'string'
      ) {
        return parsed as RefreshTokenRecord;
      }
    } catch {
      // Not JSON — fall through to legacy plain-hash treatment.
    }
    // Legacy format: the entire stored string is the bcrypt hash of the jti.
    return { currentHash: storedRaw };
  }

  /**
   * Checks whether `incomingJti` matches the `previousHash` of `record` and the rotation
   * occurred within the configured `reuseWindowMs` grace window.
   * Returns the cached token pair if the window is active, `null` otherwise.
   */
  private async checkGraceWindow(
    incomingJti: string,
    record: RefreshTokenRecord,
  ): Promise<{ accessToken: string; refreshToken: string } | null> {
    if (this.reuseWindowMs <= 0 || !record.previousHash || !record.rotatedAt) {
      return null;
    }
    if (Date.now() - record.rotatedAt > this.reuseWindowMs) {
      return null;
    }
    const isPreviousValid = await this.bcryptService.comparePassword(incomingJti, record.previousHash);
    if (!isPreviousValid) {
      return null;
    }
    return record.cachedTokens ?? null;
  }

  /**
   * Builds the `RefreshTokenRecord` that will replace the current stored record after rotation.
   * When `reuseWindowMs > 0`, the current hash is preserved as `previousHash` together with
   * the cached new token pair so that grace-window hits can return an idempotent response.
   */
  private async buildRotatedRecord(
    currentRecord: RefreshTokenRecord,
    newPair: { accessToken: string; refreshToken: string },
  ): Promise<RefreshTokenRecord> {
    const decodedNew = this.jwtService.decode(newPair.refreshToken);
    const newJti: string =
      decodedNew && typeof decodedNew !== 'string' ? (decodedNew['jti'] as string) : '';
    const newHash = await this.bcryptService.hashPassword(newJti);

    const newRecord: RefreshTokenRecord = { currentHash: newHash };

    if (this.reuseWindowMs > 0) {
      newRecord.previousHash = currentRecord.currentHash;
      newRecord.rotatedAt = Date.now();
      newRecord.cachedTokens = newPair;
    }

    return newRecord;
  }

  private buildUserFields(user: Entity, fieldsToBuild: (keyof Entity)[]) {
    return this.buildInstance(fieldsToBuild.reduce<Entity>(
      (acc, field) => (
        user[field] === undefined ? acc : { ...acc, [field]: user[field] }
      ),
      {} as Entity,
    ));
  }

  /** Keeps only the properties `register` is allowed to persist: login, password, `registerBodyFields`. */
  private pickRegisterFields(body: Partial<Entity>): Partial<Entity> {
    const allowed = [this.loginField, this.passwordField, ...this.registerBodyFields];

    return allowed.reduce<Partial<Entity>>(
      (acc, field) => (body?.[field] === undefined ? acc : { ...acc, [field]: body[field] }),
      {},
    );
  }

  /**
   * Drops from an account update every property the caller may never write: technical keys, the
   * password/refresh-token fields, `@ProtectedField()` ones and `additionalFieldsToExclude`.
   * The login field is dropped too unless `keepLoginField` — set when a `beforeSaveCallback` is
   * there to decide whether a login change goes through (it returns what is persisted).
   * A dotted key (`'profile.role'`) is judged on its first segment.
   */
  private stripUpdateAccountFields(update: Partial<Entity>, keepLoginField: boolean): Partial<Entity> {
    const excluded = new Set<string>([
      ...baseEntityKeysToExclude<Entity>(),
      ...getProtectedFieldKeys(this.entity),
      ...(keepLoginField ? [] : [this.loginField]),
      this.passwordField,
      ...(this.refreshTokenField ? [this.refreshTokenField] : []),
      ...this.updateAccountExcludedFields,
    ].map(String));

    return Object.fromEntries(
      Object.entries(update ?? {}).filter(([key]) => !excluded.has(key.split('.')[0])),
    ) as Partial<Entity>;
  }

  /** 400 unless every value is a string — an object would be read as a MongoDB operator by a query. */
  private assertStrings(...values: unknown[]): void {
    if (values.some((value) => typeof value !== 'string')) {
      throw new BadRequestException('Invalid or missing argument');
    }
  }

  private checkFieldsValidity(userToCreate: Partial<Entity>): void {
    const errors: string[] = [];

    if (!userToCreate[this.loginField]) {
      errors.push(`${String(this.loginField)} property is required`);
    }

    const password = userToCreate[this.passwordField];

    if (!password) {
      errors.push(`${String(this.passwordField)} property is required`);
    } else if (this.isPasswordTooShort(password)) {
      errors.push(this.passwordTooShortMessage(String(this.passwordField)));
    }

    if (!errors.length) {
      return;
    }

    throw new BadRequestException(errors);
  }

  /** `password.minLength` check, 400 with a class-validator-style message (`field` names the body property). */
  private assertPasswordMinLength(password: string, field: string): void {
    if (this.isPasswordTooShort(password)) {
      throw new BadRequestException([this.passwordTooShortMessage(field)]);
    }
  }

  private isPasswordTooShort(password: unknown): boolean {
    return !!this.passwordMinLength && String(password).length < this.passwordMinLength;
  }

  private passwordTooShortMessage(field: string): string {
    return `${field} must be longer than or equal to ${this.passwordMinLength} characters`;
  }
}