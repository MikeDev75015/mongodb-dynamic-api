import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ExecutionContext } from '@nestjs/common';
import { WsException } from '@nestjs/websockets';
import { WsRateLimitGuard } from './ws-rate-limit.guard';

describe('WsRateLimitGuard', () => {
  const contextFor = (socket: object) => ({ getArgs: () => [socket] }) as unknown as ExecutionContext;
  const client = contextFor({ id: 'sock-1', handshake: { address: '10.0.0.1' } });
  const otherClient = contextFor({ id: 'sock-2', handshake: { address: '10.0.0.2' } });
  const tooManyRequests = new WsException('Too Many Requests');

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('should always allow when no rate limit is configured', () => {
    const guard = new WsRateLimitGuard(undefined, 'auth-login');

    for (let call = 0; call < 50; call++) {
      expect(guard.canActivate(client)).toBe(true);
    }
  });

  it('should refuse the calls beyond the limit within the window, per client', () => {
    const guard = new WsRateLimitGuard({ limit: 2, ttl: 1000 }, 'auth-login');

    expect(guard.canActivate(client)).toBe(true);
    expect(guard.canActivate(client)).toBe(true);
    expect(() => guard.canActivate(client)).toThrow(tooManyRequests);
    expect(() => guard.canActivate(client)).toThrow(tooManyRequests);
    expect(guard.canActivate(otherClient)).toBe(true);
  });

  it('should allow again once the window is over', () => {
    const guard = new WsRateLimitGuard({ limit: 1, ttl: 1000 }, 'auth-login');

    expect(guard.canActivate(client)).toBe(true);
    expect(() => guard.canActivate(client)).toThrow(tooManyRequests);

    vi.advanceTimersByTime(1000);

    expect(guard.canActivate(client)).toBe(true);
  });

  it('should keep the client blocked for blockDuration after the window', () => {
    const guard = new WsRateLimitGuard({ limit: 1, ttl: 1000, blockDuration: 5000 }, 'auth-login');

    expect(guard.canActivate(client)).toBe(true);
    expect(() => guard.canActivate(client)).toThrow(tooManyRequests);

    vi.advanceTimersByTime(1500);
    expect(() => guard.canActivate(client)).toThrow(tooManyRequests);

    vi.advanceTimersByTime(4500);
    expect(guard.canActivate(client)).toBe(true);
  });

  it('should fall back to the socket id when the handshake carries no address', () => {
    const guard = new WsRateLimitGuard({ limit: 1, ttl: 1000 }, 'auth-login');
    const first = contextFor({ id: 'sock-a' });
    const second = contextFor({ id: 'sock-b' });

    expect(guard.canActivate(first)).toBe(true);
    expect(guard.canActivate(second)).toBe(true);
    expect(() => guard.canActivate(first)).toThrow(tooManyRequests);
  });

  it('should purge expired counters once the store grows large, keeping the live ones', () => {
    const guard = new WsRateLimitGuard({ limit: 1, ttl: 1000 }, 'auth-login');
    const entries = guard['entries'];

    for (let index = 0; index < 10000; index++) {
      entries.set(`expired-${index}`, { count: 1, resetAt: Date.now() - 1, blockedUntil: 0 });
    }
    entries.set('live', { count: 1, resetAt: Date.now() + 1000, blockedUntil: 0 });

    expect(guard.canActivate(client)).toBe(true);

    expect(entries.size).toBe(2);
    expect(entries.has('live')).toBe(true);
  });
});
