import { Type, UseGuards, UseInterceptors } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ApiProperty, IntersectionType, PartialType, PickType } from '@nestjs/swagger';
import { ConnectedSocket, MessageBody, SubscribeMessage, WsException } from '@nestjs/websockets';
import { WsRateLimitGuard } from '../../../guards/ws-rate-limit.guard';
import { BaseGateway } from '../../../gateways';
import { allowBodyFields } from '../../../helpers/allow-body-fields.helper';
import { stripTokenClaims } from '../../../helpers/auth-token.helper';
import { DYNAMIC_API_AUTHENTICATED_ROOM } from '../../../helpers/authenticated-room.constant';
import { isEmpty } from '../../../helpers/lodash.helper';
import { isNotEmptyObject } from '../../../helpers/format.helper';
import { removeRouteHandler } from '../../../helpers/remove-route-handler.helper';
import { stripBusinessValidators } from '../../../helpers/strip-business-validators.helper';
import { DynamicApiEventRegistryStore } from '../../../helpers/event-registry.store';
import { ExtendedSocket } from '../../../interfaces';
import { EntityBodyMixin } from '../../../mixins';
import { BaseEntity } from '../../../models';
import { buildAuthBroadcastData } from '../auth-broadcast.helper';
import { authOperationStorage } from '../auth-operation-context';
import {
  AUTH_CHANGE_PASSWORD_EVENT,
  AUTH_GET_ACCOUNT_BROADCAST_EVENT,
  AUTH_GET_ACCOUNT_EVENT,
  AUTH_LOGIN_BROADCAST_EVENT,
  AUTH_LOGIN_EVENT,
  AUTH_LOGOUT_ALL_EVENT,
  AUTH_LOGOUT_EVENT,
  AUTH_REFRESH_TOKEN_EVENT,
  AUTH_REGISTER_BROADCAST_EVENT,
  AUTH_REGISTER_EVENT,
  AUTH_RESET_PASSWORD_EVENT,
  AUTH_UPDATE_ACCOUNT_BROADCAST_EVENT,
  AUTH_UPDATE_ACCOUNT_EVENT,
} from '../auth-events.constants';
import { ChangePasswordDto } from '../dtos/change-password.dto';
import { ResetPasswordDto } from '../dtos/reset-password.dto';
import { JwtSocketAuthGuard, JwtSocketRefreshGuard, MultiSessionGuard, ResetPasswordGuard } from '../guards';
import { AuthGatewayConstructor, AuthService, DynamicApiGetAccountOptions, DynamicApiLoginOptions, DynamicApiRefreshTokenOptions, DynamicApiRegisterOptions, DynamicApiResetPasswordOptions, DynamicApiUpdateAccountOptions } from '../interfaces';
import { AuthSocketPoliciesGuardMixin } from './auth-policies-guard.mixin';

function AuthGatewayMixin<Entity extends BaseEntity>(
  userEntity: Type<Entity>,
  {
    loginField,
    passwordField,
    abilityPredicate: loginAbilityPredicate,
    useInterceptors: loginUseInterceptors = [],
    broadcast: loginBroadcastConfig,
    rateLimit: loginRateLimit,
  }: DynamicApiLoginOptions<Entity>,
  {
    additionalFields: additionalSocketRegisterFields,
    protected: registerProtected,
    abilityPredicate: registerAbilityPredicate,
    useInterceptors: registerUseInterceptors = [],
    broadcast: registerBroadcastConfig,
    disabled: registerDisabled = false,
    rateLimit: registerRateLimit,
  }: DynamicApiRegisterOptions<Entity> = {},
  {
    resetPasswordUseInterceptors = [],
    changePasswordUseInterceptors = [],
    ...resetPasswordOptions
  }: DynamicApiResetPasswordOptions<Entity> = {},
  {
    useInterceptors: updateAccountUseInterceptors = [],
    broadcast: updateAccountBroadcastConfig,
    disabled: updateAccountDisabled = false,
    ...updateAccountOptions
  }: DynamicApiUpdateAccountOptions<Entity> = {},
  {
    useInterceptors: getAccountUseInterceptors = [],
    broadcast: getAccountBroadcastConfig,
  }: DynamicApiGetAccountOptions<Entity> = {},
  {
    useInterceptors: refreshTokenUseInterceptors = [],
    multiSession = false,
    rateLimit: refreshTokenRateLimit,
  }: DynamicApiRefreshTokenOptions<Entity> = {}
): AuthGatewayConstructor<Entity> {
  if (loginBroadcastConfig) {
    DynamicApiEventRegistryStore.register({
      event: loginBroadcastConfig.eventName || AUTH_LOGIN_BROADCAST_EVENT,
      routeType: 'Auth',
      entityName: userEntity.name,
      displayedName: userEntity.name,
      channel: 'ws',
      hasRoomTargeting: !!loginBroadcastConfig.rooms,
      hasAbilityPredicate: typeof loginBroadcastConfig.enabled === 'function',
      isCustomEventName: !!loginBroadcastConfig.eventName,
    });
  }

  // A disabled handler never fires its broadcast: don't advertise its event either.
  if (registerBroadcastConfig && !registerDisabled) {
    DynamicApiEventRegistryStore.register({
      event: registerBroadcastConfig.eventName || AUTH_REGISTER_BROADCAST_EVENT,
      routeType: 'Auth',
      entityName: userEntity.name,
      displayedName: userEntity.name,
      channel: 'ws',
      hasRoomTargeting: !!registerBroadcastConfig.rooms,
      hasAbilityPredicate: typeof registerBroadcastConfig.enabled === 'function',
      isCustomEventName: !!registerBroadcastConfig.eventName,
    });
  }

  if (getAccountBroadcastConfig) {
    DynamicApiEventRegistryStore.register({
      event: getAccountBroadcastConfig.eventName || AUTH_GET_ACCOUNT_BROADCAST_EVENT,
      routeType: 'Auth',
      entityName: userEntity.name,
      displayedName: userEntity.name,
      channel: 'ws',
      hasRoomTargeting: !!getAccountBroadcastConfig.rooms,
      hasAbilityPredicate: typeof getAccountBroadcastConfig.enabled === 'function',
      isCustomEventName: !!getAccountBroadcastConfig.eventName,
    });
  }

  if (updateAccountBroadcastConfig && !updateAccountDisabled) {
    DynamicApiEventRegistryStore.register({
      event: updateAccountBroadcastConfig.eventName || AUTH_UPDATE_ACCOUNT_BROADCAST_EVENT,
      routeType: 'Auth',
      entityName: userEntity.name,
      displayedName: userEntity.name,
      channel: 'ws',
      hasRoomTargeting: !!updateAccountBroadcastConfig.rooms,
      hasAbilityPredicate: typeof updateAccountBroadcastConfig.enabled === 'function',
      isCustomEventName: !!updateAccountBroadcastConfig.eventName,
    });
  }

  // @ts-ignore
  class AuthSocketBodyPasswordFieldDto extends PickType(userEntity, [passwordField]) {
    @ApiProperty()
      // @ts-ignore
    [passwordField]: string;
  }

  const AuthSocketLoginFieldDto = PickType(userEntity, [loginField]);
  // Login only matches credentials against the DB — it must never re-run the login field's
  // own DB-aware business validators (e.g. `@IsUnique` on `email`), which PickType otherwise
  // copies verbatim and which would wrongly reject login for any account that already exists.
  stripBusinessValidators(AuthSocketLoginFieldDto);

  // @ts-ignore
  class AuthSocketLoginDto extends IntersectionType(
    AuthSocketLoginFieldDto,
    AuthSocketBodyPasswordFieldDto,
  ) {}

  allowBodyFields(AuthSocketLoginDto, [loginField, passwordField]);

  const additionalSocketMandatoryFields: (keyof Entity)[] = [];
  const additionalSocketOptionalFields: (keyof Entity)[] = [];

  if (!additionalSocketRegisterFields) {
    additionalSocketRegisterFields = [];
  }

  additionalSocketRegisterFields.forEach((field) => {
    if (typeof field === 'string') {
      additionalSocketOptionalFields.push(field);
      return;
    }

    const { required, name } = field as { name: keyof Entity, required?: boolean };

    if (required) {
      additionalSocketMandatoryFields.push(name);
    } else {
      additionalSocketOptionalFields.push(name);
    }
  });

  // @ts-ignore
  class AuthSocketRegisterDto extends IntersectionType(
    PickType(userEntity, [loginField, ...additionalSocketMandatoryFields]),
    additionalSocketOptionalFields?.length
      ? IntersectionType(
        AuthSocketBodyPasswordFieldDto,
        PartialType(PickType(userEntity, additionalSocketOptionalFields)),
      )
      : AuthSocketBodyPasswordFieldDto,
  ) {}

  allowBodyFields(AuthSocketRegisterDto, [loginField, passwordField, ...additionalSocketMandatoryFields]);
  allowBodyFields(AuthSocketRegisterDto, additionalSocketOptionalFields, true);

  class AuthUpdateAccountDto extends EntityBodyMixin(
    userEntity,
    true,
    [
      loginField,
      passwordField,
      ...updateAccountOptions.additionalFieldsToExclude ?? [],
    ],
  ) {}

  class AuthRegisterPoliciesGuard extends AuthSocketPoliciesGuardMixin(userEntity, registerAbilityPredicate) {}

  class AuthUpdateAccountPoliciesGuard extends AuthSocketPoliciesGuardMixin(
    userEntity,
    updateAccountOptions.abilityPredicate,
  ) {}

  class BaseAuthGateway extends BaseGateway<Entity> {
    constructor(
      protected readonly service: AuthService<Entity>,
      protected readonly jwtService: JwtService,
    ) {
      super(jwtService);
    }

    @UseGuards(new JwtSocketAuthGuard())
    @UseInterceptors(...getAccountUseInterceptors)
    @SubscribeMessage(AUTH_GET_ACCOUNT_EVENT)
    async getAccount(@ConnectedSocket() socket: ExtendedSocket<Entity>) {
      const account = socket.user ? await this.service.getAccount(socket.user) : undefined;

      if (getAccountBroadcastConfig && account) {
        const broadcastData = buildAuthBroadcastData(account, getAccountBroadcastConfig.fields);
        this.broadcastIfNeeded(
          socket,
          getAccountBroadcastConfig.eventName ?? AUTH_GET_ACCOUNT_BROADCAST_EVENT,
          [broadcastData],
          getAccountBroadcastConfig,
        );
      }

      return { event: AUTH_GET_ACCOUNT_EVENT, data: account };
    }

    @UseGuards(new JwtSocketAuthGuard(), new AuthUpdateAccountPoliciesGuard())
    @UseInterceptors(...updateAccountUseInterceptors)
    @SubscribeMessage(AUTH_UPDATE_ACCOUNT_EVENT)
    async updateAccount(
      @ConnectedSocket() socket: ExtendedSocket<Entity>,
      @MessageBody() body: AuthUpdateAccountDto,
    ) {
      const account = socket.user
        ? await authOperationStorage.run('updateAccount', async () => this.service.updateAccount(socket.user, body))
        : undefined;

      if (updateAccountBroadcastConfig && account && !('accessToken' in account)) {
        const broadcastData = buildAuthBroadcastData(account as Partial<Entity>, updateAccountBroadcastConfig.fields);
        this.broadcastIfNeeded(
          socket,
          updateAccountBroadcastConfig.eventName ?? AUTH_UPDATE_ACCOUNT_BROADCAST_EVENT,
          [broadcastData],
          updateAccountBroadcastConfig,
        );
      }

      return { event: AUTH_UPDATE_ACCOUNT_EVENT, data: account };
    }

    @UseGuards(new WsRateLimitGuard(loginRateLimit, AUTH_LOGIN_EVENT))
    @UseInterceptors(...loginUseInterceptors)
    @SubscribeMessage(AUTH_LOGIN_EVENT)
    async login(
      @ConnectedSocket() socket: ExtendedSocket<Entity>,
      @MessageBody() { [loginField]: login, [passwordField]: password }: AuthSocketLoginDto,
    ) {
      // Credentials are mandatory: the user a handshake token already put on the socket must never
      // stand in for them, or any access token could be traded for a fresh access + refresh pair.
      const user = login && password
        ? await this.service.validateUser(login as string, password as string)
        : null;

      if (!user) {
        throw new WsException('Unauthorized');
      }

      socket.user = user;

      if (loginAbilityPredicate && !loginAbilityPredicate(socket.user)) {
        throw new WsException('Access denied');
      }

      // An anonymous socket that logs in starts receiving authenticated-only broadcasts.
      await socket.join(DYNAMIC_API_AUTHENTICATED_ROOM);

      const result = await authOperationStorage.run('login', async () => this.service.login(socket.user));

      if (loginBroadcastConfig) {
        const broadcastData = buildAuthBroadcastData(socket.user, loginBroadcastConfig.fields);
        this.broadcastIfNeeded(
          socket,
          loginBroadcastConfig.eventName ?? AUTH_LOGIN_BROADCAST_EVENT,
          [broadcastData],
          loginBroadcastConfig,
        );
      }

      return { event: AUTH_LOGIN_EVENT, data: result };
    }

    @UseGuards(new WsRateLimitGuard(registerRateLimit, AUTH_REGISTER_EVENT), new AuthRegisterPoliciesGuard())
    @UseInterceptors(...registerUseInterceptors)
    @SubscribeMessage(AUTH_REGISTER_EVENT)
    async register(
      @ConnectedSocket() socket: ExtendedSocket<Entity>,
      @MessageBody() data: AuthSocketRegisterDto,
    ) {
      this.addUserToSocket(socket, !registerProtected && !registerAbilityPredicate);

      const result = await authOperationStorage.run('register', async () => this.service.register(data));

      if (registerBroadcastConfig) {
        const decoded = this.jwtService.decode(result.accessToken);
        const userPayload = stripTokenClaims((decoded && typeof decoded !== 'string' ? decoded : {}) as Record<string, unknown>);
        const broadcastData = buildAuthBroadcastData(userPayload as Partial<Entity>, registerBroadcastConfig.fields);
        this.broadcastIfNeeded(
          socket,
          registerBroadcastConfig.eventName ?? AUTH_REGISTER_BROADCAST_EVENT,
          [broadcastData],
          registerBroadcastConfig,
        );
      }

      return { event: AUTH_REGISTER_EVENT, data: result };
    }

    @UseGuards(
      new ResetPasswordGuard(isNotEmptyObject(resetPasswordOptions)),
      new WsRateLimitGuard(resetPasswordOptions.rateLimit, AUTH_RESET_PASSWORD_EVENT),
    )
    @UseInterceptors(...resetPasswordUseInterceptors)
    @SubscribeMessage(AUTH_RESET_PASSWORD_EVENT)
    async resetPassword(@MessageBody() { email }: ResetPasswordDto) {
      if (isEmpty(resetPasswordOptions)) {
        throw new WsException('This feature is not enabled');
      }

      return {
        event: AUTH_RESET_PASSWORD_EVENT,
        data: await this.service.resetPassword(email),
      };
    }

    @UseGuards(
      new ResetPasswordGuard(isNotEmptyObject(resetPasswordOptions)),
      new WsRateLimitGuard(resetPasswordOptions.changePasswordRateLimit, AUTH_CHANGE_PASSWORD_EVENT),
    )
    @UseInterceptors(...changePasswordUseInterceptors)
    @SubscribeMessage(AUTH_CHANGE_PASSWORD_EVENT)
    async changePassword(@MessageBody() { resetPasswordToken, newPassword }: ChangePasswordDto) {
      if (isEmpty(resetPasswordOptions)) {
        throw new WsException('This feature is not enabled');
      }

      return {
        event: AUTH_CHANGE_PASSWORD_EVENT,
        data: await this.service.changePassword(resetPasswordToken, newPassword),
      };
    }

    @UseGuards(new WsRateLimitGuard(refreshTokenRateLimit, AUTH_REFRESH_TOKEN_EVENT), new JwtSocketRefreshGuard())
    @UseInterceptors(...refreshTokenUseInterceptors)
    @SubscribeMessage(AUTH_REFRESH_TOKEN_EVENT)
    async refreshToken(@ConnectedSocket() socket: ExtendedSocket<Entity>) {
      const rawToken = socket.handshake.query.refreshToken as string;
      const result = socket.user ? await this.service.refreshToken(socket.user, rawToken) : undefined;

      return { event: AUTH_REFRESH_TOKEN_EVENT, data: result };
    }

    @UseGuards(new JwtSocketRefreshGuard())
    @SubscribeMessage(AUTH_LOGOUT_EVENT)
    async logout(@ConnectedSocket() socket: ExtendedSocket<Entity>) {
      if (socket.user) {
        await this.service.logout(socket.user);
      }

      return { event: AUTH_LOGOUT_EVENT, data: undefined };
    }

    @UseGuards(new MultiSessionGuard(multiSession), new JwtSocketRefreshGuard())
    @SubscribeMessage(AUTH_LOGOUT_ALL_EVENT)
    async logoutAll(@ConnectedSocket() socket: ExtendedSocket<Entity>) {
      if (socket.user) {
        await this.service.logoutAllSessions(socket.user);
      }

      return { event: AUTH_LOGOUT_ALL_EVENT, data: undefined };
    }
  }

  // Same as the HTTP controller: a disabled handler is removed so the gateway never listens for
  // its event (`register.disabled` / `updateAccount.disabled`).
  if (registerDisabled) {
    removeRouteHandler(BaseAuthGateway.prototype, 'register');
  }

  if (updateAccountDisabled) {
    removeRouteHandler(BaseAuthGateway.prototype, 'updateAccount');
  }

  return BaseAuthGateway;
}

export { AuthGatewayMixin };
