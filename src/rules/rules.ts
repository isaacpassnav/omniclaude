/**
 * Reglas del dueño (`.omniclaude/reglas.json`): único lugar donde se define qué puede hacer el bot.
 * Solo se editan en la laptop: el motor prohíbe a Claude leer o escribir esa carpeta.
 * Agregan o endurecen; lo prohibido en `src/policy/` no se puede quitar desde aquí.
 */
import { existsSync, readFileSync } from 'node:fs';
import { z } from 'zod';
import { ConfigError } from '../config/errors.js';

/** Nombre del archivo dentro de la carpeta de estado. */
export const RULES_FILE = 'reglas.json';

/** Plantilla de las ramas de trabajo; {fecha} y {tarea} se reemplazan. */
export const DEFAULT_WORK_BRANCH = 'omni/{fecha}-{tarea}';

const Text = z.string().trim().min(1);
const ScriptName = z.string().regex(/^[\w:-]+$/, 'nombre de script inválido');

/** "1-6" → de 1:00 a 6:00; "off" → sin bloqueo. */
const NightLock = z
  .string()
  .regex(/^(off|([01]?\d|2[0-3])-([01]?\d|2[0-3]))$/i, 'usa el formato "1-6" (horas de 0 a 23) u "off"')
  .transform((s) => {
    const [from = '', to = ''] = s.split('-');
    return /^off$/i.test(s) || Number(from) === Number(to) ? null : { from: Number(from), to: Number(to) };
  });

const RuleSchema = z.strictObject({
  /** Expresión regular sobre el comando o la ruta (con "/"), sin distinguir mayúsculas. */
  match: z.string().min(1).transform((s, ctx): RegExp => {
    try {
      return new RegExp(s, 'i');
    } catch {
      ctx.addIssue({ code: 'custom', message: 'expresión regular inválida' });
      return z.NEVER;
    }
  }),
  /** Solo se puede endurecer: no existe "allow". */
  action: z.enum(['ask', 'deny']),
  reason: Text,
});

const ProjectSchema = z.strictObject({
  name: z.string().regex(/^[\w.-]+$/, 'usa solo letras, números, ".", "_" y "-"'),
  path: z.string().min(3),
  baseBranch: Text.optional(),
  protectedBranches: z.array(Text).default([]),
  workBranch: z.string().regex(/^[\w./{}-]+$/, 'patrón de rama inválido').includes('{tarea}').default(DEFAULT_WORK_BRANCH),
  verifyScripts: z.array(ScriptName).optional(),
  checks: z.array(ScriptName).optional(),
  rules: z.array(RuleSchema).default([]),
  allowMerge: z.boolean().default(false),
  openWithoutCode: z.boolean().default(false),
});

const LimitsSchema = z.strictObject({
  defaultLevel: z.enum(['basico', 'intermedio']).default('basico'),
  /** Minutos para responder un permiso antes de rechazarlo solo. */
  approvalMinutes: z.number().int().min(1).max(240).default(10),
  maxTurns: z.number().int().min(1).default(200),
  sessionMinutes: z.number().int().min(5).default(240),
  /** Costo estimado (USD) al que Claude termina su tarea y se pregunta si sigue. */
  sessionUsd: z.number().min(1).default(20),
  /** Mensajes o acciones por minuto que ponen el candado. */
  actionsPerMinute: z.number().int().min(5).default(30),
  /** Minutos que dura el nivel absoluto antes de volver a intermedio. */
  absoluteMinutes: z.number().int().min(5).max(720).default(120),
  /** Tope por script de verificación. */
  checkMinutes: z.number().int().min(1).max(60).default(10),
});

const RulesSchema = z.strictObject({
  version: z.literal(1),
  business: z.strictObject({ name: Text, description: Text }),
  /** Carpeta que contiene los proyectos. */
  root: z.string().min(3),
  /** Otras carpetas cuyos repos git se pueden abrir. */
  extraRoots: z.array(z.string().min(3)).default([]),
  baseBranch: Text,
  protectedBranches: z.array(Text).default([]),
  /** Se aplican en código a todos los proyectos. */
  rules: z.array(RuleSchema).default([]),
  /** Reglas en texto: van al prompt de Claude y al brief, pero nada las hace cumplir. */
  guidelines: z.array(Text).default([]),
  /** Scripts de package.json que corren sin preguntar en intermedio. */
  verifyScripts: z.array(ScriptName).default(['test', 'lint', 'build', 'typecheck', 'format', 'check']),
  /** Scripts que deben pasar en absoluto y antes de /merge. */
  checks: z.array(ScriptName).default(['typecheck', 'lint', 'test']),
  limits: LimitsSchema.prefault({}),
  nightLock: NightLock.prefault('1-6'),
  projects: z.array(ProjectSchema).default([]),
});

/** Reglas validadas, con los valores por defecto puestos. */
export type Rules = z.output<typeof RulesSchema>;
/** Reglas tal como se escriben en el archivo. */
export type RulesInput = z.input<typeof RulesSchema>;

/** Valida unas reglas ya leídas. Lanza {@link ConfigError} con todos los problemas. */
export function parseRules(raw: unknown, source = RULES_FILE): Rules {
  const parsed = RulesSchema.safeParse(raw);
  if (parsed.success) return parsed.data;
  const issues = parsed.error.issues.map((i) => `- ${i.path.join('.') || '(archivo)'}: ${i.message}`).join('\n');
  throw new ConfigError(`Reglas inválidas (${source}):\n${issues}`);
}

/** Lee y valida el archivo de reglas. Si falta o es inválido lanza {@link ConfigError}: sin reglas no hay bot. */
export function loadRules(file: string): Rules {
  if (!existsSync(file)) {
    throw new ConfigError(`Faltan las reglas (${file}).\nCréalas con: omni init   (o: pnpm rules:init)\nModelo: reglas.example.json`);
  }
  return parseRules(readJson(file), file);
}

/** Lee un JSON aceptando BOM (el Bloc de notas lo agrega). */
export function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch (err) {
    throw new ConfigError(`${file} no es JSON válido: ${err instanceof Error ? err.message : String(err)}`);
  }
}
