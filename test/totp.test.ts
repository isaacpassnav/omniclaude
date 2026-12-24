import { describe, expect, it } from 'vitest';
import { fromBase32, newTotpSecret, toBase32, totpCode, verifyTotp } from '../src/security/totp.js';

// Clave de los vectores de prueba públicos del RFC 6238.
const RFC = toBase32(Buffer.from('12345678901234567890'));

describe('TOTP', () => {
  it('coincide con los vectores del RFC 6238', () => {
    expect(totpCode(RFC, Math.floor(59 / 30))).toBe('287082');
    expect(totpCode(RFC, Math.floor(1111111109 / 30))).toBe('081804');
    expect(totpCode(RFC, Math.floor(20000000000 / 30))).toBe('353130');
  });
  it('base32 ida y vuelta', () => {
    const s = newTotpSecret();
    expect(s).toMatch(/^[A-Z2-7]{32}$/);
    expect(toBase32(fromBase32(s))).toBe(s);
  });
  it('acepta ±30 s y rechaza lo demás', () => {
    const now = 1_700_000_000_000;
    const c = Math.floor(now / 30_000);
    expect(verifyTotp(RFC, totpCode(RFC, c), 0, now)).toBe(c);
    expect(verifyTotp(RFC, totpCode(RFC, c - 1), 0, now)).toBe(c - 1);
    expect(verifyTotp(RFC, totpCode(RFC, c - 3), 0, now)).toBeNull();
    expect(verifyTotp(RFC, '12345', 0, now)).toBeNull();
  });
  it('un código usado no sirve dos veces', () => {
    const now = 1_700_000_000_000;
    const c = Math.floor(now / 30_000);
    expect(verifyTotp(RFC, totpCode(RFC, c), c, now)).toBeNull();
  });
});
