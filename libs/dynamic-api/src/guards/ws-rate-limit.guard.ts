import { CanActivate, ExecutionContext } from '@nestjs/common';
import { WsException } from '@nestjs/websockets';
import { ExtendedSocket, RateLimitConfig } from '../interfaces';

/** Counter kept for one client on one event. */
interface WsRateLimitEntry {
  count: number;
  /** Epoch ms at which the current window ends. */
  resetAt: number;
  /** Epoch ms until which the client stays refused after exceeding the limit. */
  blockedUntil: number;
}

/** Entries beyond which expired counters are purged on the next call. */
const WS_RATE_LIMIT_PURGE_THRESHOLD = 10000;

/**
 * Applies a route's `rateLimit` to its WebSocket event, so the socket channel cannot be used to
 * get around the limit set on the HTTP route. Counts per client address and per event, in the
 * memory of the current process (each instance of a multi-instance deployment counts on its own).
 * A no-op when `config` is undefined. Refuses with a `Too Many Requests` exception.
 *
 * @internal Not part of the public API.
 */
export class WsRateLimitGuard implements CanActivate {
  private readonly entries = new Map<string, WsRateLimitEntry>();

  constructor(
    private readonly config: RateLimitConfig | undefined,
    private readonly event: string,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    if (!this.config) {
      return true;
    }

    const [socket] = context.getArgs<[ExtendedSocket]>();
    const { limit, ttl, blockDuration = 0 } = this.config;
    const now = Date.now();
    const key = `${this.event}:${socket.handshake?.address ?? socket.id}`;

    this.purgeExpired(now);

    let entry = this.entries.get(key);

    if (!entry || (entry.resetAt <= now && entry.blockedUntil <= now)) {
      entry = { count: 0, resetAt: now + ttl, blockedUntil: 0 };
      this.entries.set(key, entry);
    }

    if (entry.blockedUntil > now) {
      throw new WsException('Too Many Requests');
    }

    entry.count += 1;

    if (entry.count > limit) {
      entry.blockedUntil = entry.resetAt + blockDuration;
      throw new WsException('Too Many Requests');
    }

    return true;
  }

  private purgeExpired(now: number): void {
    if (this.entries.size < WS_RATE_LIMIT_PURGE_THRESHOLD) {
      return;
    }

    for (const [key, entry] of this.entries) {
      if (entry.resetAt <= now && entry.blockedUntil <= now) {
        this.entries.delete(key);
      }
    }
  }
}
