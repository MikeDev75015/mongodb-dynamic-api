import { CACHE_MANAGER, CacheModule } from '@nestjs/cache-manager';
import { DynamicModule, Module } from '@nestjs/common';
import { APP_GUARD, APP_INTERCEPTOR, Reflector } from '@nestjs/core';
import { HttpAdapterHost } from '@nestjs/core/helpers/http-adapter-host';
import { MongooseModule } from '@nestjs/mongoose';
import { Cache } from 'cache-manager';
import { createDynamicApiBroadcastGateway } from './gateways/dynamic-api-broadcast.gateway';
import { DynamicApiJwtAuthGuard } from './guards/dynamic-api-jwt-auth.guard';
import { buildSchemaFromEntity } from './helpers/schema.helper';
import { getDefaultRouteDescription } from './helpers/route-description.helper';
import { initializeConfigFromOptions } from './helpers/socket-config.helper';
import { isValidVersion } from './helpers/format.helper';
import { DynamicApiCachePathRegistryStore } from './helpers/cache-path-registry.store';
import { DynamicApiCacheInterceptor } from './interceptors/dynamic-api-cache.interceptor';
import { CachePurgeConfig, DynamicApiCacheOptions, DynamicApiForFeatureOptions, DynamicApiForRootOptions, DynamicApiRouteConfig, DynamicApiWebSocketOptions, GatewayOptions, OnAfterSaveErrorHook, RoutesConfig, RouteType } from './interfaces';
import { DYNAMIC_API_GLOBAL_STATE } from './interfaces/dynamic-api-options.interface';
import { DynamicApiGlobalState } from './interfaces/dynamic-api-global-state.interface';
import { RouteModule } from './interfaces/dynamic-api-route-module.type';
import { BaseEntity } from './models';
import { AuthModule, DynamicApiAuthOptions, DynamicApiConfigModule } from './modules';
import { assertJwtSecrets } from './modules/auth/jwt-secrets.helper';
import { IMPLICIT_ROUTE_VALIDATION_OPTIONS } from './pipes/dynamic-api-validation.pipe';
import { AggregateModule, createCachePurgeController, CreateManyModule, CreateOneModule, DeleteManyModule, DeleteOneModule, DuplicateManyModule, DuplicateOneModule, GetManyModule, GetOneModule, ReplaceOneModule, UpdateManyModule, UpdateOneModule, createCustomRouteController, createCustomRouteGateway, resolveCachePurgeOptions } from './routes';
import { DynamicApiCacheService } from './services';
import { DynamicApiBroadcastService } from './services/dynamic-api-broadcast/dynamic-api-broadcast.service';
import { DynamicApiGlobalStateService } from './services/dynamic-api-global-state/dynamic-api-global-state.service';

/**
 * DynamicApiModule is a module that provides dynamic API functionality.
 * It includes methods for setting up the module at the root level and for individual features.
 * It also includes a state service for managing global state.
 */
@Module({})
export class DynamicApiModule {
  /**
   * The global state service for the DynamicApiModule.
   * It is initialized with a default state.
   */
  static readonly state = new DynamicApiGlobalStateService();

  /**
   * Sets up the DynamicApiModule at the root level.
   * It requires a MongoDB URI and optionally accepts root options for configuring the module.
   * @param {string} uri - The MongoDB URI.
   * @param {DynamicApiForRootOptions} options - The root options for configuring the module.
   * @returns {DynamicModule} - The configured DynamicApiModule.
   */
  static forRoot<Entity extends BaseEntity = any>(
    uri: string,
    {
      useGlobalCache = true,
      cacheOptions = {},
      cachePurge,
      useAuth,
      routesConfig,
      webSocket,
      broadcastGatewayOptions,
      onAfterSaveError,
      connectionOptions,
    }: DynamicApiForRootOptions<Entity> = {},
  ): DynamicModule {
    if (!uri) {
      throw new Error(
        'You must provide a valid mongodb uri in the forRoot method to use MongoDB Dynamic API',
      );
    }

    if (useAuth?.userEntity) {
      assertJwtSecrets(useAuth.jwt);
    }

    this.state.set([
      'partial',
      this.buildStateFromOptions(
        uri,
        useGlobalCache,
        cacheOptions,
        { useAuth, routesConfig, webSocket, broadcastGatewayOptions, onAfterSaveError, cachePurge },
      ),
    ]);

    return {
      module: DynamicApiModule,
      imports: [
        DynamicApiConfigModule.register(this.state.get()),
        CacheModule.register({ isGlobal: true, ...cacheOptions }),
        MongooseModule.forRoot(
          uri,
          // connectionName last: the module's own connection name is not overridable.
          { ...connectionOptions, connectionName: this.state.get('connectionName') },
        ),
        ...(
          useAuth?.userEntity ? [
            AuthModule.forRoot<Entity>({ ...useAuth, webSocket: useAuth.webSocket ?? webSocket }),
          ] : []
        ),
      ],
      providers: [
        {
          provide: APP_GUARD,
          inject: [Reflector, DYNAMIC_API_GLOBAL_STATE],
          useFactory: (
            reflector: Reflector,
            state: DynamicApiGlobalState,
          ) => {
            return new DynamicApiJwtAuthGuard(reflector, state);
          },
        },
      ],
      exports: [DynamicApiConfigModule],
    };
  }

  /**
   * Sets up the DynamicApiModule for a specific feature.
   * It requires an entity and optionally accepts feature options for configuring the module.
   * @param {DynamicApiForFeatureOptions} options - The feature options for configuring the module.
   * @returns {Promise<DynamicModule>} - A promise that resolves with the configured DynamicApiModule.
   */
  static forFeature<Entity extends BaseEntity>({
    entity,
    controllerOptions,
    routes,
    webSocket: featureWebSocket,
    extraImports,
    extraProviders,
    extraControllers,
    customRoutes = [],
  }: DynamicApiForFeatureOptions<Entity>): Promise<DynamicModule> {
    const schema = buildSchemaFromEntity(entity);
    const databaseModule = MongooseModule.forFeature(
      [{ name: entity.name, schema }],
      this.state.get('connectionName'),
    );

    DynamicApiGlobalStateService.addEntitySchema(entity, schema);
    DynamicApiCachePathRegistryStore.register(entity.name, controllerOptions.path);

    return new Promise((resolve, reject) => {
      const waitForState = setTimeout(() => {
        reject(new Error('Dynamic API state could not be initialized. Please check your configuration.'));
      }, 5000);

      DynamicApiGlobalStateService.onInitialized().subscribe((stateInitialized) => {
        if (!stateInitialized) {
          return;
        }

        if (waitForState) {
          clearTimeout(waitForState);
        }

        const {
          version: controllerVersion,
          validationPipeOptions: controllerValidationPipeOptions,
          routesConfig: controllerRoutesConfig,
        } = controllerOptions;

        // Build custom-route controllers (must be done before apiModule construction)
        const customRouteControllers = customRoutes.map((customRoute) =>
          createCustomRouteController(
            entity,
            controllerOptions,
            customRoute,
            controllerVersion,
            controllerValidationPipeOptions,
          ),
        );

        // Build custom-route gateways for entries that declare webSocket
        const customRouteGateways = customRoutes
          .filter((cr) => cr.webSocket)
          .map((customRoute) => {
            const wsOptions = customRoute.webSocket
              ? initializeConfigFromOptions(customRoute.webSocket)
              : DynamicApiModule.state.get<GatewayOptions>('gatewayOptions') ?? null;

            return createCustomRouteGateway(
              entity,
              controllerOptions,
              customRoute,
              controllerVersion,
              controllerValidationPipeOptions,
              wsOptions ?? {},
            );
          });

        const needsDatabaseModule = customRouteControllers.length > 0 || customRouteGateways.length > 0;

        const castType = (t: RouteType) => t;
        const castModule = (m: RouteModule) => m;

        const moduleByRouteType: Map<RouteType, RouteModule> = new Map([
          [castType('CreateMany'), castModule(CreateManyModule)],
          [castType('CreateOne'), castModule(CreateOneModule)],
          [castType('DeleteMany'), castModule(DeleteManyModule)],
          [castType('DeleteOne'), castModule(DeleteOneModule)],
          [castType('DuplicateMany'), castModule(DuplicateManyModule)],
          [castType('DuplicateOne'), castModule(DuplicateOneModule)],
          [castType('GetMany'), castModule(GetManyModule)],
          [castType('GetOne'), castModule(GetOneModule)],
          [castType('ReplaceOne'), castModule(ReplaceOneModule)],
          [castType('UpdateMany'), castModule(UpdateManyModule)],
          [castType('UpdateOne'), castModule(UpdateOneModule)],
          [castType('Aggregate'), castModule(AggregateModule)],
        ]);

        routes = this.setDefaultRoutes(
          this.state.get('routesConfig'),
          controllerRoutesConfig,
          routes,
        );

        const isCacheEnabledForFeature = this.state.get('isGlobalCacheEnabled') && !controllerOptions.disableCache;
        const cachePurgeOptions = resolveCachePurgeOptions(
          this.state.get<CachePurgeConfig>('cachePurge'),
          controllerOptions.cachePurge,
        );

        const apiModule = {
          module: DynamicApiModule,
          imports: [
            // Ensure databaseModule is available for custom-route controllers / guards
            ...(needsDatabaseModule ? [databaseModule] : []),
            ...routes.map((routeConfig) => {
              const {
                type,
                description: routeDescription,
                version: routeVersion,
                validationPipeOptions: routeValidationPipeOptions,
                webSocket: routeWebSocket,
              } = routeConfig;

              const module = moduleByRouteType.get(type);

              const description = routeDescription ?? getDefaultRouteDescription(type, entity.name);

              const version = routeVersion ?? controllerVersion;
              if (version && !isValidVersion(version)) {
                reject(
                  new Error(
                    `Invalid version ${version} for ${type} route.`
                    + ' Version must be a string that matches numeric format, e.g. 1, 2, 3, ..., 99.',
                  ),
                );
                return;
              }

              const validationPipeOptions = routeValidationPipeOptions ?? controllerValidationPipeOptions;

              // @ts-ignore
              return module.forFeature(
                databaseModule,
                entity,
                controllerOptions,
                { ...routeConfig, description },
                version,
                validationPipeOptions ?? IMPLICIT_ROUTE_VALIDATION_OPTIONS,
                routeWebSocket ?? featureWebSocket,
                extraImports,
                extraProviders,
                extraControllers,
              );
            }),
          ],
          controllers: [
            ...customRouteControllers,
            ...(
              isCacheEnabledForFeature && cachePurgeOptions.enabled
                ? [createCachePurgeController(entity, controllerOptions, cachePurgeOptions.authAbilityPredicate)]
                : []
            ),
          ],
          providers: [
            {
              provide: APP_INTERCEPTOR,
              inject: [CACHE_MANAGER, Reflector, HttpAdapterHost, DYNAMIC_API_GLOBAL_STATE, DynamicApiCacheService],
              useFactory: (
                cacheManager: Cache,
                reflector: Reflector,
                httpAdapterHost: HttpAdapterHost,
                state: DynamicApiGlobalState,
                cacheService: DynamicApiCacheService,
              ) => {
                return new DynamicApiCacheInterceptor(cacheManager, reflector, httpAdapterHost, state, cacheService);
              },
            },
            ...(
              routes.some((r) => r.broadcast) ? [
                DynamicApiBroadcastService,
                createDynamicApiBroadcastGateway(
                  this.state.get<GatewayOptions>('broadcastGatewayOptions')
                  ?? this.state.get<GatewayOptions>('gatewayOptions')
                  ?? {},
                ),
              ] : []
            ),
            ...customRouteGateways,
          ],
        };

        resolve(apiModule);
      });
    });
  }

  /**
   * Builds the global state from the provided options.
   * @param uri
   * @param {boolean} useGlobalCache - Whether to use global cache.
   * @param {DynamicApiCacheOptions} cacheOptions - The cache options.
   * @param options - The remaining `forRoot` options.
   * @param {DynamicApiAuthOptions} options.useAuth - The auth options.
   * @param options.routesConfig - The route's configurations.
   * @param options.webSocket - The web socket options.
   * @param options.broadcastGatewayOptions
   * @param options.onAfterSaveError - Global hook invoked when `callback` fails on any route.
   * @param options.cachePurge - Default options for every entity's cache purge route.
   * @returns {{ initialized: boolean; isGlobalCacheEnabled: boolean }} - The built state.
   */
  private static buildStateFromOptions(
    uri: string,
    useGlobalCache: boolean,
    cacheOptions: DynamicApiCacheOptions,
    {
      useAuth,
      routesConfig,
      webSocket,
      broadcastGatewayOptions,
      onAfterSaveError,
      cachePurge,
    }: {
      useAuth?: DynamicApiAuthOptions;
      routesConfig?: Partial<RoutesConfig>;
      webSocket?: DynamicApiWebSocketOptions;
      broadcastGatewayOptions?: GatewayOptions;
      onAfterSaveError?: OnAfterSaveErrorHook;
      cachePurge?: CachePurgeConfig;
    },
  ): Partial<DynamicApiGlobalState> {
    const routesConfigState = this.state.get<RoutesConfig>('routesConfig');

    return {
      uri,
      initialized: true,
      isGlobalCacheEnabled: useGlobalCache,
      ...(
        onAfterSaveError ? { onAfterSaveError } : {}
      ),
      ...(
        cacheOptions?.excludePaths ? { cacheExcludedPaths: cacheOptions?.excludePaths } : {}
      ),
      ...(
        cacheOptions?.keyBy ? { cacheKeyBy: cacheOptions.keyBy } : {}
      ),
      ...(
        cachePurge === undefined ? {} : { cachePurge }
      ),
      ...(
        useAuth?.userEntity ? {
          isAuthEnabled: true,
          authUserEntityName: useAuth.userEntity.name,
          credentials: {
            loginField: !useAuth.login?.loginField ? 'email' : String(useAuth.login.loginField),
            passwordField: !useAuth.login?.passwordField ? 'password' : String(useAuth.login.passwordField),
          },
          jwtSecret: useAuth.jwt?.secret,
          jwtExpirationTime: useAuth.jwt?.expiresIn ?? '15m',
          jwtRefreshTokenExpiresIn: useAuth.jwt?.refreshTokenExpiresIn ?? '7d',
          jwtRefreshSecret: useAuth.jwt?.refreshSecret,
          jwtRefreshUseCookie: useAuth.refreshToken?.useCookie ?? false,
          refreshTokenOnUpdate: useAuth.updateAccount?.refreshTokenOnUpdate ?? false,
          refreshTokenField: useAuth.refreshToken?.refreshTokenField
            ? String(useAuth.refreshToken.refreshTokenField)
            : undefined,
          refreshTokenMultiSession: useAuth.refreshToken?.multiSession ?? false,
          refreshTokenMaxSessions: useAuth.refreshToken?.maxSessions,
          additionalRequestFields: (useAuth.login?.additionalFields ?? []).map(String),
          gatewayOptions: initializeConfigFromOptions(webSocket),
        } : {}
      ),
      ...(
        routesConfig?.excluded?.length || routesConfig?.defaults.length ? {
          routesConfig: {
            defaults: routesConfig.defaults?.length ? routesConfig.defaults : routesConfigState.defaults,
            excluded: routesConfig.excluded ?? [],
          },
        } : {}
      ),
      gatewayOptions: initializeConfigFromOptions(webSocket),
      ...(
        broadcastGatewayOptions ? { broadcastGatewayOptions } : {}
      ),
    };
  }

  /**
   * Sets default routes if none are configured.
   * @param {DynamicApiRouteConfig[]} routes - The routes to configure.
   * @param stateRoutesConfig - The state route's state configurations.
   * @param controllerRoutesConfig - The controller routes configuration.
   * @returns {DynamicApiRouteConfig[]} - The configured routes.
   */
  private static setDefaultRoutes<Entity extends BaseEntity>(
    stateRoutesConfig: RoutesConfig,
    controllerRoutesConfig: Partial<RoutesConfig> = {},
    routes: DynamicApiRouteConfig<Entity>[] = [],
  ): DynamicApiRouteConfig<Entity>[] {
    const defaults = controllerRoutesConfig.defaults ?? stateRoutesConfig.defaults;
    const excluded = controllerRoutesConfig.excluded ?? stateRoutesConfig.excluded;

    const routesWithSubPath = routes.filter((route) => route.subPath);
    const routesWithoutSubPath = routes.filter((route) => !route.subPath && !defaults.includes(route.type));

    return routesWithSubPath.concat(routesWithoutSubPath, defaults.filter(
      (type) => !excluded.includes(type),
    )
    .map((type) => {
      const configuredRoute = routes.find((route) => route.type === type && !route.subPath);

      return configuredRoute ?? { type };
    }));
  }
}
