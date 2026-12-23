/**
 * Redacción de secretos antes de que cualquier texto salga a Telegram o al log.
 * Base: patrones de medex/scripts/check-secrets.mjs + proveedores comunes + valores conocidos.
 */

export const REDACTED = '[REDACTADO]';

interface Rule {
  name: string;
  re: RegExp;
  /** Si existe, conserva el grupo 1 (p. ej. "TOKEN=") y redacta el resto. */
  keepPrefix?: boolean;
}

const RULES: Rule[] = [
  { name: 'Clave privada PEM', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g },
  { name: 'JWT', re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g },
  { name: 'Anthropic', re: /\bsk-ant-[A-Za-z0-9_-]{10,}/g },
  { name: 'OpenAI', re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/g },
  { name: 'Telegram bot', re: /\b\d{6,12}:AA[A-Za-z0-9_-]{30,}\b/g },
  { name: 'GitHub', re: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g },
  { name: 'AWS key id', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { name: 'Google API', re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { name: 'Slack', re: /\bxox[abposr]-[A-Za-z0-9-]{10,}/g },
  { name: 'Stripe/Culqi', re: /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g },
  { name: 'Resend', re: /\bre_[A-Za-z0-9]{20,}\b/g },
  { name: 'Sentry', re: /\bsntrys_[A-Za-z0-9_=+/.-]{20,}/g },
  { name: 'Supabase secret', re: /\bsb_(?:secret|publishable)_[A-Za-z0-9_-]{20,}\b/g },
  { name: 'Vercel', re: /\bvercel_[A-Za-z0-9]{20,}\b/gi },
  { name: 'npm', re: /\bnpm_[A-Za-z0-9]{36}\b/g },
  // usuario:contraseña@ en cualquier URL (postgres://, https://, redis://...)
  { name: 'URL con contraseña', re: /([a-z][a-z0-9+.-]*:\/\/[^\s:@/]+:)[^\s@/]+(?=@)/gi, keepPrefix: true },
  { name: 'Bearer', re: /(\bBearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, keepPrefix: true },
  // NOMBRE_SECRETO=valor  /  "apiKey": "valor"  /  password: valor
  {
    name: 'Asignación de secreto',
    re: /(\b[A-Za-z0-9_]*(?:api[_-]?key|secret|token|password|passwd|pwd|private[_-]?key|access[_-]?key|client[_-]?secret|database[_-]?url|db[_-]?url|connection[_-]?string|encryption[_-]?key)[A-Za-z0-9_]*["']?\s*[:=]\s*["']?)[^\s"',;]{6,}/gi,
    keepPrefix: true,
  },
];

/** Nombres de variables de entorno cuyo valor se trata como secreto. */
const SECRET_NAME = /(key|secret|token|password|passwd|pwd|credential|auth|cookie|session|database_url|db_url|dsn|private)/i;

/**
 * Redactor con patrones fijos + valores secretos conocidos (de .env, del entorno del bot).
 * Un único punto de salida: todo lo que va a Telegram o al log pasa por {@link Redactor.redact}.
 */
export class Redactor {
  private known: string[] = [];

  /** Registra valores exactos a ocultar (ignora los muy cortos para no romper texto normal). */
  addKnownValues(values: Iterable<string>): void {
    const set = new Set(this.known);
    for (const v of values) {
      const t = v.trim();
      if (t.length >= 8) set.add(t);
    }
    // Más largos primero, para que un valor que contiene a otro se tape entero.
    this.known = [...set].sort((a, b) => b.length - a.length);
  }

  /** Registra los valores de variables con nombre de secreto (p. ej. de process.env o un .env). */
  addFromEnvMap(env: Record<string, string | undefined>): void {
    const values: string[] = [];
    for (const [name, value] of Object.entries(env)) {
      if (value && SECRET_NAME.test(name)) values.push(value);
    }
    this.addKnownValues(values);
  }

  /** Devuelve el texto con todos los secretos detectados reemplazados por [REDACTADO]. */
  redact(text: string): string {
    let out = text;
    for (const value of this.known) {
      if (out.includes(value)) out = out.split(value).join(REDACTED);
    }
    for (const rule of RULES) {
      out = out.replace(rule.re, (match: string, prefix: unknown) =>
        rule.keepPrefix && typeof prefix === 'string' ? `${prefix}${REDACTED}` : REDACTED,
      );
    }
    return out;
  }

  /** Indica si el texto contiene algo que se redactaría. */
  hasSecrets(text: string): boolean {
    return this.redact(text) !== text;
  }
}

/** Parsea el contenido de un archivo .env (KEY=VALUE, comillas opcionales, # comentarios). */
export function parseDotEnv(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_.]*)\s*=\s*(.*)$/.exec(line);
    if (!m?.[1]) continue;
    let value = (m[2] ?? '').trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    out[m[1]] = value;
  }
  return out;
}
