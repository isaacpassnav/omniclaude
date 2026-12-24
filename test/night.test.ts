import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/env.js';
import { nightEnd } from '../src/security/night.js';

const at = (h: number, m = 0): Date => new Date(2026, 11, 24, h, m);

describe('franja nocturna', () => {
  it('de 1 a 6: incluye la 1:00 y excluye las 6:00', () => {
    const w = { from: 1, to: 6 };
    expect(nightEnd(at(0, 59), w)).toBeNull();
    expect(nightEnd(at(1), w)).toEqual(at(6));
    expect(nightEnd(at(5, 59), w)).toEqual(at(6));
    expect(nightEnd(at(6), w)).toBeNull();
  });
  it('puede cruzar la medianoche', () => {
    const w = { from: 23, to: 5 };
    expect(nightEnd(at(23, 30), w)).toEqual(new Date(2026, 11, 25, 5));
    expect(nightEnd(at(2), w)).toEqual(at(5));
    expect(nightEnd(at(12), w)).toBeNull();
  });
  it('se configura en .env, con 1-6 por defecto', () => {
    const base = { TELEGRAM_TOKEN: `123456:${'a'.repeat(35)}` };
    expect(loadConfig(base).NIGHT_LOCK).toEqual({ from: 1, to: 6 });
    expect(loadConfig({ ...base, NIGHT_LOCK: '23-5' }).NIGHT_LOCK).toEqual({ from: 23, to: 5 });
    expect(loadConfig({ ...base, NIGHT_LOCK: 'off' }).NIGHT_LOCK).toBeNull();
    expect(() => loadConfig({ ...base, NIGHT_LOCK: '1-25' })).toThrow(/NIGHT_LOCK/);
  });
});
