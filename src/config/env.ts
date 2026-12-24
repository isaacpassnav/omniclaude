import { z } from 'zod';
import type { Level } from '../policy/types.js';
import type { Rules } from '../rules/rules.js';
import { ConfigError } from './errors.js';

const EnvSchema = z.object({
  TELEGRAM_TOKEN: z.string().regex(/^\d{6,12}:[A-Za-z0-9_-]{30,}$/, 'TELEGRAM_TOKEN falta o no tiene formato de token de bot'),
  STATE_DIR: z.string().default('.omniclaude'),
});

/** Variables que antes se leían de `.env` y ahora viven en `reglas.json`. */
export const MOVED_VARS = [
  'WORKDEV_ROOT', 'DEFAULT_LEVEL', 'APPROVAL_TIMEOUT_MIN', 'BASE_BRANCH', 'VERIFY_SCRIPTS', 'MAX_TURNS', 'MAX_SESSION_MIN',
  'MAX_SESSION_USD', 'ABUSE_MAX_PER_MIN', 'NIGHT_LOCK', 'ABSOLUTE_MAX_MIN', 'ABSOLUTE_CHECKS', 'CHECK_TIMEOUT_MIN',
] as const;

/** Lo secreto y lo técnico, desde `.env`. */
export type EnvConfig = z.infer<typeof EnvSchema>;

/** Configuración del bot: `.env` más los topes de las reglas. */
export interface AppConfig extends EnvConfig {
  WORKDEV_ROOT: string;
  APPROVAL_TIMEOUT_MIN: number;
  MAX_TURNS: number;
  MAX_SESSION_MIN: number;
  MAX_SESSION_USD: number;
  ABUSE_MAX_PER_MIN: number;
  NIGHT_LOCK: Rules['nightLock'];
  ABSOLUTE_MAX_MIN: number;
  ABSOLUTE_CHECKS: readonly string[];
  CHECK_TIMEOUT_MIN: number;
  /** Reglas en texto que se le recuerdan a Claude. */
  guidelines: readonly string[];
  defaultLevel: Level;
}

/**
 * Valida las variables de entorno. Lanza {@link ConfigError} con la lista de problemas.
 * Nunca incluye valores en el mensaje (podrían ser secretos).
 */
export function loadEnv(source: NodeJS.ProcessEnv = process.env): EnvConfig {
  const parsed = EnvSchema.safeParse(source);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `- ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new ConfigError(`Configuración inválida en .env:\n${issues}`);
  }
  // Ignorarlas en silencio dejaría al dueño creyendo que un tope sigue vigente.
  const moved = MOVED_VARS.filter((k) => source[k] !== undefined);
  if (moved.length > 0) throw new ConfigError(`Estas variables ya no van en .env, sino en reglas.json: ${moved.join(', ')}.\nPásalas ahí y bórralas de .env.`);
  return parsed.data;
}

/** Une `.env` y reglas en la configuración que usa el bot. */
export function buildConfig(env: EnvConfig, rules: Rules): AppConfig {
  const { limits } = rules;
  return {
    ...env,
    WORKDEV_ROOT: rules.root,
    APPROVAL_TIMEOUT_MIN: limits.approvalMinutes,
    MAX_TURNS: limits.maxTurns,
    MAX_SESSION_MIN: limits.sessionMinutes,
    MAX_SESSION_USD: limits.sessionUsd,
    ABUSE_MAX_PER_MIN: limits.actionsPerMinute,
    NIGHT_LOCK: rules.nightLock,
    ABSOLUTE_MAX_MIN: limits.absoluteMinutes,
    ABSOLUTE_CHECKS: rules.checks,
    CHECK_TIMEOUT_MIN: limits.checkMinutes,
    guidelines: rules.guidelines,
    defaultLevel: limits.defaultLevel,
  };
}
