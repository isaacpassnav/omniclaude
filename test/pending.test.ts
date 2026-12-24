import { describe, expect, it, vi } from 'vitest';
import { PendingRegistry } from '../src/bridge/pending.js';
import { RateGuard } from '../src/security/guard.js';

describe('PendingRegistry', () => {
  it('resuelve una sola vez (clic duplicado se ignora)', async () => {
    const reg = new PendingRegistry();
    const p = reg.wait<string>('a', 'permiso', null);
    expect(reg.resolve('a', 'aprobar')).toBe(true);
    expect(reg.resolve('a', 'rechazar')).toBe(false);
    await expect(p).resolves.toEqual({ ok: true, value: 'aprobar' });
  });

  it('expira y luego ignora la respuesta tardía', async () => {
    vi.useFakeTimers();
    const reg = new PendingRegistry();
    const p = reg.wait<string>('b', 'permiso', 1000);
    vi.advanceTimersByTime(1001);
    await expect(p).resolves.toEqual({ ok: false, reason: 'timeout' });
    expect(reg.resolve('b', 'aprobar')).toBe(false);
    vi.useRealTimers();
  });

  it('tras una suspensión vence por hora de reloj aunque el temporizador no corriera', async () => {
    const reg = new PendingRegistry();
    const start = Date.now();
    const clic = reg.wait<string>('s1', 'permiso', 60_000);
    const latido = reg.wait<string>('s2', 'permiso', 60_000);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start + 61_000);
    expect(reg.resolve('s1', 'aprobar')).toBe(false);
    reg.expireOverdue();
    clock.mockRestore();
    await expect(clic).resolves.toEqual({ ok: false, reason: 'timeout' });
    await expect(latido).resolves.toEqual({ ok: false, reason: 'timeout' });
  });

  it('se cancela con AbortSignal', async () => {
    const reg = new PendingRegistry();
    const ac = new AbortController();
    const p = reg.wait('c', 'x', null, ac.signal);
    ac.abort();
    await expect(p).resolves.toEqual({ ok: false, reason: 'aborted' });
  });

  it('cancelAll vacía todo', async () => {
    const reg = new PendingRegistry();
    const p1 = reg.wait('d', 'x', null);
    const p2 = reg.wait('e', 'y', null);
    expect(reg.list()).toHaveLength(2);
    reg.cancelAll();
    await expect(p1).resolves.toMatchObject({ ok: false, reason: 'cancelled' });
    await expect(p2).resolves.toMatchObject({ ok: false, reason: 'cancelled' });
    expect(reg.list()).toHaveLength(0);
  });
});

describe('RateGuard', () => {
  it('dispara al superar el máximo por minuto', () => {
    const g = new RateGuard(3);
    const t = 1_000_000;
    expect(g.hit(t)).toBe(false);
    expect(g.hit(t + 1)).toBe(false);
    expect(g.hit(t + 2)).toBe(false);
    expect(g.hit(t + 3)).toBe(true);
    expect(g.hit(t + 61_000)).toBe(false);
  });
});
