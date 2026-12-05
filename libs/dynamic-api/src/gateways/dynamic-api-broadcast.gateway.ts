import { Inject, UseFilters, UseGuards } from '@nestjs/common';
import { ConnectedSocket, MessageBody, OnGatewayInit, SubscribeMessage, WebSocketGateway, WebSocketServer, WsException } from '@nestjs/websockets';
import { Server } from 'socket.io';
import { DynamicAPIWsExceptionFilter } from '../filters';
import { JwtSocketGuard } from '../guards';
import { DynamicApiWsConfigStore } from '../helpers/ws-config.store';
import { ExtendedSocket, GatewayOptions } from '../interfaces';
import { MongoDBDynamicApiLogger } from '../logger/mongo-dynamic-api.logger';
import { DynamicApiBroadcastService } from '../services/dynamic-api-broadcast/dynamic-api-broadcast.service';

/** @internal Not part of the public API. */
/** Normalizes a `join-rooms` / `leave-rooms` payload to a list of room names, refusing anything else. */
function toRoomList(rooms: unknown): string[] {
  const roomList = Array.isArray(rooms) ? rooms : [rooms];

  if (!roomList.length || roomList.some((room) => typeof room !== 'string' || !room)) {
    throw new WsException('Invalid rooms');
  }

  return roomList as string[];
}

function createDynamicApiBroadcastGateway(options: GatewayOptions = {}) {
  @WebSocketGateway(options)
  class DynamicApiBroadcastGateway implements OnGatewayInit {
    /** @internal */
    readonly logger = new MongoDBDynamicApiLogger('DynamicApiBroadcastGateway');

    @WebSocketServer()
    readonly server: Server;

    constructor(
      @Inject(DynamicApiBroadcastService)
      readonly broadcastService: DynamicApiBroadcastService,
    ) {}

    afterInit(server: Server) {
      this.broadcastService.setWsServer(server);
    }

    @UseFilters(new DynamicAPIWsExceptionFilter())
    @UseGuards(new JwtSocketGuard())
    @SubscribeMessage('join-rooms')
    async joinRooms(
      @ConnectedSocket() socket: ExtendedSocket,
      @MessageBody() body: { rooms: string | string[] },
    ) {
      const roomList = toRoomList(body?.rooms);
      const { authorizeRoom } = DynamicApiWsConfigStore;

      if (authorizeRoom) {
        // All or nothing: every room is checked before the socket joins any of them.
        const decisions = await Promise.all(roomList.map(async (room) => authorizeRoom(socket.user, room, socket)));

        if (decisions.some((allowed) => allowed !== true)) {
          throw new WsException('Access denied');
        }
      }

      roomList.forEach((room) => socket.join(room));

      if (DynamicApiWsConfigStore.debug) {
        this.logger.log(`[WS] joinRooms – socket=${socket.id}, rooms=${JSON.stringify(roomList)}`);
      }

      return { event: 'join-rooms', data: roomList };
    }

    @UseFilters(new DynamicAPIWsExceptionFilter())
    @UseGuards(new JwtSocketGuard())
    @SubscribeMessage('leave-rooms')
    leaveRooms(
      @ConnectedSocket() socket: ExtendedSocket,
      @MessageBody() body: { rooms: string | string[] },
    ) {
      const roomList = toRoomList(body?.rooms);
      roomList.forEach((room) => socket.leave(room));

      if (DynamicApiWsConfigStore.debug) {
        this.logger.log(`[WS] leaveRooms – socket=${socket.id}, rooms=${JSON.stringify(roomList)}`);
      }

      return { event: 'leave-rooms', data: roomList };
    }
  }

  return DynamicApiBroadcastGateway;
}

export { createDynamicApiBroadcastGateway };

