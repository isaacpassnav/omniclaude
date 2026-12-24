import { z } from 'zod';
import { LEVELS, type Level } from '../policy/types.js';

/** Convierte "a,b,c" en ["a","b","c"] sin vacíos. */
const csv = z
  .string()
  .transform((s) => s.split(',').map((x) => x.trim()).filter(Boolean));

/** "1-6" → de 1:00 a 6:00; "off" → sin bloqueo. */
const nightWindow = z
  .string()
  .regex(/^(off|([01]?\d|2[0-3])-([01]?\d|2[0-3]))$/i, 'usa el formato "1-6" (horas de 0 a 23) u "off"')
  .transform((s) => {
    const [from = '', to = ''] = s.split('-');
    return /^off$/i.test(s) || Number(from) === Number(to) ? null : { from: Number(from), to: Number(to) };
  });

const EnvSchema = z.object({
  TELEGRAM_TOKEN: z.string().regex(/^\d{6,12}:[A-Za-z0-9_-]{30,}$/, 'TELEGRAM_TOKEN falta o no tiene formato de token de bot'),
  WORKDEV_ROOT: z.string().min(3).default('D:\\workDev'),
  DEFAULT_LEVEL: z.enum(['basico', 'intermedio']).default('basico'),
  APPROVAL_TIMEOUT_MIN: z.coerce.number().int().min(1).max(240).default(10),
  BASE_BRANCH: z.string().min(1).default('main'),
  VERIFY_SCRIPTS: csv.default(['test', 'lint', 'build', 'typecheck', 'format', 'check']),
  MAX_TURNS: z.coerce.number().int().min(1).default(200),
  MAX_SESSION_MIN: z.coerce.number().int().min(5).default(240),
  /** Costo estimado (USD) al que la sesión se pausa y pregunta si sigue. */
  MAX_SESSION_USD: z.coerce.number().min(1).default(20),
  ABUSE_MAX_PER_MIN: z.coerce.number().int().min(5).default(30),
  /** Franja en la que el bot pide el código antes de obedecer. */
  NIGHT_LOCK: nightWindow.default({ from: 1, to: 6 }),
  /** Minutos que dura el nivel absoluto antes de volver a intermedio. */
  ABSOLUTE_MAX_MIN: z.coerce.number().int().min(5).max(720).default(120),
  /** Scripts que se corren tras cada turno en absoluto (si existen en el proyecto). */
  ABSOLUTE_CHECKS: csv.default(['typecheck', 'lint', 'test']),
  CHECK_TIMEOUT_MIN: z.coerce.number().int().min(1).max(60).default(10),
  STATE_DIR: z.string().default('.omniclaude'),
});

/** Configuración validada del bot. */
export type AppConfig = z.infer<typeof EnvSchema> & { defaultLevel: Level };

/** Error de configuración con mensaje legible en español. */
export class ConfigError extends Error {
  override readonly name = 'ConfigError';
}

/**
 * Valida las variables de entorno. Lanza {@link ConfigError} con la lista de problemas.
 * Nunca incluye valores en el mensaje (podrían ser secretos).
 */
export function loadConfig(source: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = EnvSchema.safeParse(source);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `- ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new ConfigError(`Configuración inválida en .env:\n${issues}`);
  }
  const level = parsed.data.DEFAULT_LEVEL;
  if (!LEVELS.includes(level)) throw new ConfigError(`DEFAULT_LEVEL inválido`);
  return { ...parsed.data, defaultLevel: level };
}
