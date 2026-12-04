import { applyDecorators, Controller, Get, Inject, Query, Type } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { Public } from '../../decorators';
import {
  DYNAMIC_API_PRESENCE_ADAPTER,
  PresenceAdapter,
  PresenceResponse,
} from '../../interfaces';

/** Instance shape of the controller built by {@link createPresenceController}. */
interface PresenceControllerInstance {
  getOnlineUsers(room?: string): Promise<PresenceResponse>;
}

/**
 * Builds the optional HTTP endpoint that exposes the current presence state
 * (`enableController: true` in `DynamicApiPresenceModule.register()`).
 *
 * With `isPublic: true` the route is decorated with `@Public()`, so it stays reachable when the
 * global `DynamicApiJwtAuthGuard` is active. With `isPublic: false`
 * (`PresenceRegisterOptions.authenticatedOnly`) it is left to that guard and needs a valid
 * access token.
 *
 * Routes:
 *  - `GET /presence`           — returns all online user IDs.
 *  - `GET /presence?room=xxx`  — returns online user IDs in a specific room.
 */
function createPresenceController(isPublic: boolean): Type<PresenceControllerInstance> {
  @ApiTags('Presence')
  @Controller('presence')
  class PresenceController implements PresenceControllerInstance {
    constructor(
      @Inject(DYNAMIC_API_PRESENCE_ADAPTER)
      private readonly presenceAdapter: PresenceAdapter,
    ) {}

    @applyDecorators(isPublic ? Public() : ApiBearerAuth())
    @Get()
    @ApiOperation({ summary: 'Get online user IDs (optionally filtered by room)' })
    @ApiQuery({ name: 'room', required: false, type: String })
    @ApiOkResponse({
      description: 'List of online user IDs.',
      schema: {
        type: 'object',
        properties: {
          onlineUserIds: { type: 'array', items: { type: 'string' } },
        },
      },
    })
    async getOnlineUsers(@Query('room') room?: string): Promise<PresenceResponse> {
      const onlineUserIds = await this.presenceAdapter.getOnlineUserIds(room);
      return { onlineUserIds };
    }
  }

  return PresenceController;
}

/** Public `GET /presence` controller — kept for apps that reference the class directly. */
const PresenceController = createPresenceController(true);

export { createPresenceController, PresenceController };
export type { PresenceControllerInstance };
