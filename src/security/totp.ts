import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const STEP_SEC = 30;

/** Codifica bytes en base32 (RFC 4648, sin relleno). */
export function toBase32(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += ALPHABET.charAt((value >>> bits) & 31);
    }
    value &= (1 << bits) - 1;
  }
  if (bits > 0) out += ALPHABET.charAt((value << (5 - bits)) & 31);
  return out;
}

/** Decodifica base32. Lanza si hay caracteres inválidos. */
export function fromBase32(text: string): Buffer {
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const c of text.toUpperCase().replace(/[\s=]/g, '')) {
    const i = ALPHABET.indexOf(c);
    if (i < 0) throw new Error('Clave base32 inválida');
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((value >>> bits) & 255);
    }
    value &= (1 << bits) - 1;
  }
  return Buffer.from(out);
}

/** Genera una clave TOTP nueva (160 bits, base32). */
export function newTotpSecret(): string {
  return toBase32(randomBytes(20));
}

/** Código TOTP de 6 dígitos (RFC 6238, SHA-1) para un contador de 30 s. */
export function totpCode(secret: string, counter: number): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = createHmac('sha1', fromBase32(secret)).update(msg).digest();
  const offset = h.readUInt8(h.length - 1) & 15;
  return String((h.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

/**
 * Verifica un código con tolerancia de ±30 s. Devuelve el contador aceptado o null.
 * Un contador menor o igual a `lastCounter` se rechaza: cada código sirve una sola vez.
 */
export function verifyTotp(secret: string, code: string, lastCounter: number, now = Date.now()): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const current = Math.floor(now / 1000 / STEP_SEC);
  for (const c of [current, current - 1, current + 1]) {
    if (c > lastCounter && timingSafeEqual(Buffer.from(totpCode(secret, c)), Buffer.from(code))) return c;
  }
  return null;
}
