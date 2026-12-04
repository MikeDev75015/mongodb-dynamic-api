import { DynamicModule, Module } from '@nestjs/common';
import {
  DYNAMIC_API_PRESENCE_ADAPTER,
  PresenceRegisterOptions,
} from '../../interfaces';
import { DynamicApiModule } from '../../dynamic-api.module';
import { InMemoryPresenceAdapter } from './adapters/in-memory-presence.adapter';
import { RedisPresenceAdapter } from './adapters/redis-presence.adapter';
import { createPresenceController } from './presence.controller';
import { createPresenceGateway } from './presence.gateway';

/**
 * Standalone NestJS module providing WebSocket presence tracking.
 *
 * ### Usage
 * ```typescript
 * // In-memory (single instance / dev)
 * DynamicApiPresenceModule.register({ adapter: 'memory' })
 *
 * // Redis (multi-instance / production) with custom TTL
 * DynamicApiPresenceModule.register({
 *   adapter: 'redis',
 *   redisUrl: 'redis://localhost:6379',
 *   redisTtlSeconds: 90,
 *   enableController: true,
 * })
 * ```
 *
 * Imported in `AppModule` alongside `DynamicApiModule.forRoot(...)`.
 * The `PresenceGateway` shares the same WebSocket options as existing gateways
 * (same namespace / port) so no second socket server is spun up (Option B).
 */
@Module({})
export class DynamicApiPresenceModule {
  static register(options: PresenceRegisterOptions): DynamicModule {
    const {
      adapter,
      redisUrl,
      redisTtlSeconds,
      enableController = false,
      enableGateway = true,
      authenticatedOnly = false,
    } = options;

    if (adapter === 'redis' && !redisUrl) {
      throw new Error(
        'DynamicApiPresenceModule: `redisUrl` is required when adapter is "redis".',
      );
    }

    const adapterInstance =
      adapter === 'redis'
        ? new RedisPresenceAdapter(redisUrl!, redisTtlSeconds)
        : new InMemoryPresenceAdapter();

    const adapterProvider = {
      provide: DYNAMIC_API_PRESENCE_ADAPTER,
      useValue: adapterInstance,
    };

    // enableGateway: false skips registering the bundled PresenceGateway entirely — an app that
    // already runs its own gateway only wants the adapter provider, not a second set of socket
    // connect/disconnect listeners silently double-tracking presence on the same connections.
    let gatewayProviders: DynamicModule['providers'] = [];

    if (enableGateway) {
      const gatewayOptions =
        DynamicApiModule.state.get('gatewayOptions') ??
        DynamicApiModule.state.get('broadcastGatewayOptions') ??
        {};
      const GatewayClass = createPresenceGateway(gatewayOptions, authenticatedOnly);
      gatewayProviders = [{ provide: GatewayClass, useClass: GatewayClass }];
    }

    return {
      module: DynamicApiPresenceModule,
      providers: [adapterProvider, ...gatewayProviders],
      controllers: enableController ? [createPresenceController(!authenticatedOnly)] : [],
      exports: [DYNAMIC_API_PRESENCE_ADAPTER],
    };
  }
}

