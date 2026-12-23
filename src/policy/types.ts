/** Niveles de control (BRIEF §3.3). "absoluto" se habilita en la etapa 2. */
export const LEVELS = ['basico', 'intermedio', 'absoluto'] as const;
export type Level = (typeof LEVELS)[number];

/** Niveles que el bot deja elegir en esta etapa. */
export const ENABLED_LEVELS: readonly Level[] = ['basico', 'intermedio'];

/**
 * Resultado del motor de políticas.
 * - allow: se ejecuta sin preguntar.
 * - ask: se pide aprobación por Telegram.
 * - deny: prohibido; ni con aprobación.
 */
export type Decision =
  | { kind: 'allow'; reason: string }
  | { kind: 'ask'; reason: string; sensitive: boolean }
  | { kind: 'deny'; reason: string };

/** Contexto en el que se evalúa una herramienta. */
export interface PolicyContext {
  level: Level;
  /** Ruta absoluta de la carpeta del proyecto. */
  projectRoot: string;
  /** Rama actual del repo, o null si no se pudo leer. */
  currentBranch: string | null;
  /** Rama base protegida (main). */
  baseBranch: string;
  /** Scripts de package.json que cuentan como verificación (test, lint...). */
  verifyScripts: readonly string[];
  /** Carpetas fuera del proyecto que se tratan como propias (p. ej. la memoria de Claude del proyecto). */
  extraDirs?: readonly string[];
}
