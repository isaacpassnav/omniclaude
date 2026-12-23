import { describe, expect, it } from 'vitest';
import { REDACTED, Redactor, parseDotEnv } from '../src/security/redact.js';

// Valores de prueba armados en partes para que ningún escáner los tome por secretos reales.
const fake = (...parts: string[]): string => parts.join('');

describe('Redactor: patrones', () => {
  const r = new Redactor();
  const cases: [string, string][] = [
    ['Anthropic', fake('sk-ant-', 'api03-', 'abcdefghijklmnopqrstuvwxyz012345')],
    ['Telegram', fake('1234567890', ':AA', 'Hk3jd8sKJd83jdksl29dkslKDJ38dk2lsd')],
    ['GitHub', fake('ghp_', 'abcdefghijklmnopqrstuvwxyz0123456789')],
    ['AWS', fake('AKIA', 'ABCDEFGHIJKLMNOP')],
    ['JWT', fake('eyJ', 'hbGciOiJIUzI1NiJ9', '.', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', '.', 'abcdefghijklmnopqrstu')],
    ['Stripe', fake('sk_', 'live_', 'abcdefghijklmnop1234')],
    ['Supabase', fake('sb_', 'secret_', 'abcdefghijklmnopqrstuvwx')],
    ['Resend', fake('re_', 'abcdefghijklmnopqrstuvwx')],
  ];
  for (const [name, secret] of cases) {
    it(name, () => {
      const out = r.redact(`antes ${secret} después`);
      expect(out).not.toContain(secret);
      expect(out).toContain(REDACTED);
      expect(out).toContain('antes');
      expect(out).toContain('después');
    });
  }

  it('URL con contraseña conserva el usuario y el host', () => {
    const out = r.redact(`postgres://admin:${fake('Sup3r', 'Secreta')}@db.example.com:5432/app`);
    expect(out).toBe(`postgres://admin:${REDACTED}@db.example.com:5432/app`);
  });
  it('asignaciones tipo .env', () => {
    const out = r.redact(`DATABASE_URL=${fake('postgres', 'xyz123')}\nAPI_KEY="${fake('abc', 'def123456')}"\nPORT=3000`);
    expect(out).toContain(`DATABASE_URL=${REDACTED}`);
    expect(out).toContain(`API_KEY="${REDACTED}`);
    expect(out).toContain('PORT=3000');
  });
  it('JSON con password', () => {
    expect(r.redact(`{"password": "${fake('hunter', '2hunter2')}"}`)).toContain(REDACTED);
  });
  it('Bearer', () => {
    expect(r.redact(`Authorization: Bearer ${fake('abcdef', '1234567890XYZ')}`)).toBe(`Authorization: Bearer ${REDACTED}`);
  });
  it('clave PEM multilínea completa', () => {
    const word = fake('PRI', 'VATE');
    const pem = `-----BEGIN ${word} KEY-----\nMIIEvQIBADANBg\nkqhkiG9w0BAQE\n-----END ${word} KEY-----`;
    const out = r.redact(`x\n${pem}\ny`);
    expect(out).toBe(`x\n${REDACTED}\ny`);
  });
  it('texto normal intacto (emoji, código, acentos)', () => {
    const text = 'Listo ✅ — corrí `pnpm test`: 42 tests en verde. Función `getToken()` sin cambios.';
    expect(r.redact(text)).toBe(text);
  });
});

describe('Redactor: valores conocidos', () => {
  it('oculta valores exactos aunque no tengan formato conocido', () => {
    const r = new Redactor();
    r.addKnownValues([fake('mi-clave-', 'rara-sin-prefijo')]);
    expect(r.redact(`usa ${fake('mi-clave-', 'rara-sin-prefijo')} aquí`)).toBe(`usa ${REDACTED} aquí`);
  });
  it('solo toma variables con nombre de secreto del entorno', () => {
    const r = new Redactor();
    r.addFromEnvMap({ MY_SECRET: fake('valor', 'secreto1'), HOME_DIR: 'C:\\Users\\yo' });
    expect(r.redact(fake('valor', 'secreto1'))).toBe(REDACTED);
    expect(r.redact('C:\\Users\\yo')).toBe('C:\\Users\\yo');
  });
  it('ignora valores cortos', () => {
    const r = new Redactor();
    r.addKnownValues(['abc']);
    expect(r.redact('abc')).toBe('abc');
  });
});

describe('parseDotEnv', () => {
  it('lee claves, comillas y comentarios', () => {
    expect(parseDotEnv('# c\nA=1\nexport B="dos"\nC=\'tres\'\n\nD = cuatro')).toEqual({ A: '1', B: 'dos', C: 'tres', D: 'cuatro' });
  });
});
