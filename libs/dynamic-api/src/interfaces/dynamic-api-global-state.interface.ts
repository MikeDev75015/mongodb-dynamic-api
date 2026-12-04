import { GatewayMetadata } from '@nestjs/websockets';
import { Schema } from 'mongoose';
import { CachePurgeConfig } from './dynamic-api-cache-options.interface';
import { OnAfterSaveErrorHook } from './dynamic-api-service-callback.interface';
import { RouteType } from './dynamic-api-route-type.type';

/** @internal Not part of the public API. */
type Credentials = {
  loginField: string;
  passwordField: string;
};

/** @internal Not part of the public API. */
type EntitySchemas<T = any> = {
  [name: string]: Schema<T>;
}

type RoutesConfig = {
  excluded: RouteType[];
  defaults: RouteType[];
}

/** @internal Not part of the public API. */
interface DynamicApiGlobalState {
  initialized: boolean;
  uri: string;
  connectionName: string;
  isGlobalCacheEnabled: boolean;
  cacheExcludedPaths: string[];
  /** @see {@link DynamicApiCacheOptions.keyBy} */
  cacheKeyBy: 'url' | 'url+identity';
  /** `forRoot`'s `cachePurge` — default for every entity's purge route. */
  cachePurge: CachePurgeConfig;
  isAuthEnabled: boolean;
  credentials: Credentials;
  /** Class name of `useAuth.userEntity` — its password and refresh-token fields are never returned by generated routes. */
  authUserEntityName: string | undefined;
  jwtSecret: string | undefined;
  jwtExpirationTime: string | number | undefined;
  jwtRefreshTokenExpiresIn: string | number | undefined;
  jwtRefreshSecret: string | undefined;
  jwtRefreshUseCookie: boolean | undefined;
  onAfterSaveError: OnAfterSaveErrorHook | undefined;
  refreshTokenOnUpdate: boolean;
  /** `useAuth.refreshToken.refreshTokenField`, if configured — used by {@link mintTokenPair} to default its own `refreshTokenField` option. */
  refreshTokenField: string | undefined;
  /** `useAuth.refreshToken.multiSession` — used by {@link mintTokenPair} to default its own `multiSession` option. */
  refreshTokenMultiSession: boolean;
  /** `useAuth.refreshToken.maxSessions` — used by {@link mintTokenPair} when adding a session. */
  refreshTokenMaxSessions: number | undefined;
  /** `useAuth.login.additionalFields`, if configured — used by {@link mintTokenPair} to default its own `additionalFields` option. */
  additionalRequestFields: string[];
  routesConfig: RoutesConfig;
  gatewayOptions: GatewayMetadata | undefined;
  broadcastGatewayOptions: GatewayMetadata | undefined;
}

export { DynamicApiGlobalState, Credentials, EntitySchemas, RoutesConfig };
