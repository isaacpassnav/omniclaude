/** Niveles de control (BRIEF §3.3). */
export const LEVELS = ['basico', 'intermedio', 'absoluto'] as const;
export type Level = (typeof LEVELS)[number];

/** Clases de acción, de menor a mayor riesgo. */
export type ActionClass =
  | 'read'
  | 'verify'
  | 'localWrite'
  | 'networkRead'
  | 'runCode'
  | 'deps'
  | 'destructive'
  | 'pushWork'
  | 'baseWrite'
  | 'unknown'
  | 'sensitive'
  | 'forbidden';

/**
 * Resultado del motor de políticas.
 * - allow: se ejecuta sin preguntar.
 * - ask: se pide aprobación por Telegram.
 * - deny: prohibido; ni con aprobación.
 */
export type Decision =
  | { kind: 'allow'; reason: string; action: ActionClass }
  | { kind: 'ask'; reason: string; action: ActionClass; sensitive: boolean }
  | { kind: 'deny'; reason: string; action: ActionClass };

/** Regla extra del dueño: solo endurece (preguntar o prohibir). */
export interface ExtraRule {
  match: RegExp;
  action: 'ask' | 'deny';
  reason: string;
}

/** Contexto en el que se evalúa una herramienta. */
export interface PolicyContext {
  level: Level;
  /** Ruta absoluta de la carpeta del proyecto. */
  projectRoot: string;
  /** Rama actual del repo, o null si no se pudo leer. */
  currentBranch: string | null;
  /** Rama base protegida (main). */
  baseBranch: string;
  /** Otras ramas protegidas igual que la base; admiten "*". */
  protectedBranches?: readonly string[];
  /** Reglas del dueño: generales y del proyecto. */
  extraRules?: readonly ExtraRule[];
  /** Scripts de package.json que cuentan como verificación (test, lint...). */
  verifyScripts: readonly string[];
  /** Carpetas fuera del proyecto que se tratan como propias (p. ej. la memoria de Claude del proyecto). */
  extraDirs?: readonly string[];
}
