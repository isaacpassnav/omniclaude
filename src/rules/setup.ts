/** Lógica de `omni init`: preguntas para crear las reglas y migración del formato anterior. */
import { z } from 'zod';
import type { MOVED_VARS } from '../config/env.js';
import { parseRules, type RulesInput } from './rules.js';

/** Hace una pregunta y devuelve la respuesta sin espacios sobrantes. */
export type Ask = (question: string) => Promise<string>;

const list = (s: string): string[] => s.split(',').map((x) => x.trim()).filter(Boolean);
const slashes = (s: string): string => s.replace(/\\/g, '/');

/** "prisma migrate" → expresión regular que lo encuentra literal, con cualquier espacio en medio. */
export function literalPattern(text: string): string {
  return text.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
}

const required = async (ask: Ask, question: string): Promise<string> => {
  for (;;) {
    const answer = await ask(question);
    if (answer) return answer;
  }
};

async function askBusiness(ask: Ask): Promise<RulesInput['business']> {
  return {
    name: await required(ask, 'Nombre del negocio o equipo: '),
    description: await required(ask, 'Qué hace y qué es lo más delicado (una o dos frases): '),
  };
}

/** Asistente para crear reglas nuevas. `findRepos` lista los repos git de una carpeta. */
export async function askRules(ask: Ask, findRepos: (root: string) => string[]): Promise<RulesInput> {
  const business = await askBusiness(ask);
  const root = slashes(await required(ask, 'Carpeta donde están tus proyectos (ej. D:/proyectos): '));
  const baseBranch = (await ask('Rama principal, protegida [main]: ')) || 'main';
  const protectedBranches = list(await ask('Otras ramas protegidas, con comas (ej. dev, release/*) [ninguna]: '));
  const toRules = (answer: string, action: 'ask' | 'deny'): NonNullable<RulesInput['rules']> =>
    list(answer).map((t) => ({ match: literalPattern(t), action, reason: t }));
  const deny = toRules(await ask('Comandos o rutas PROHIBIDOS, con comas (ej. terraform apply, /facturacion/) [ninguno]: '), 'deny');
  const askFirst = toRules(await ask('Comandos o rutas que PIDEN PERMISO siempre (ej. prisma migrate) [ninguno]: '), 'ask');
  const guidelines: string[] = [];
  for (;;) {
    const g = await ask(guidelines.length === 0 ? 'Otras reglas en texto, una por línea (Enter vacío para terminar): ' : '  Otra: ');
    if (!g) break;
    guidelines.push(g);
  }
  const repos = findRepos(root).filter((r) => /^[\w.-]+$/.test(r));
  let projects: string[] = [];
  if (repos.length > 0) {
    const chosen = list(await ask(`Repos encontrados: ${repos.join(', ')}\nCuáles registrar, con comas [ninguno]: `)).map((c) => c.toLowerCase());
    projects = repos.filter((r) => chosen.includes(r.toLowerCase()));
  }
  return {
    version: 1, business, root, baseBranch, protectedBranches,
    rules: [...deny, ...askFirst], guidelines,
    projects: projects.map((name) => ({ name, path: `${root.replace(/\/$/, '')}/${name}` })),
  };
}

const LegacyFile = z.object({ extraRoots: z.array(z.string()).optional(), projects: z.array(z.unknown()) });

/** Convierte `projects.json` y las variables viejas de `.env` al archivo único. */
export async function migrateRules(ask: Ask, legacy: unknown, env: Partial<Record<(typeof MOVED_VARS)[number], string>>): Promise<RulesInput> {
  const old = LegacyFile.parse(legacy);
  const num = (s: string | undefined): number | undefined => (s === undefined ? undefined : Number(s));
  const raw = {
    version: 1,
    business: await askBusiness(ask),
    root: slashes(env.WORKDEV_ROOT ?? 'D:/workDev'),
    extraRoots: old.extraRoots ?? [],
    baseBranch: env.BASE_BRANCH ?? 'main',
    protectedBranches: [],
    rules: [],
    guidelines: [],
    ...(env.VERIFY_SCRIPTS === undefined ? {} : { verifyScripts: list(env.VERIFY_SCRIPTS) }),
    ...(env.ABSOLUTE_CHECKS === undefined ? {} : { checks: list(env.ABSOLUTE_CHECKS) }),
    limits: {
      defaultLevel: env.DEFAULT_LEVEL, approvalMinutes: num(env.APPROVAL_TIMEOUT_MIN), maxTurns: num(env.MAX_TURNS),
      sessionMinutes: num(env.MAX_SESSION_MIN), sessionUsd: num(env.MAX_SESSION_USD), actionsPerMinute: num(env.ABUSE_MAX_PER_MIN),
      absoluteMinutes: num(env.ABSOLUTE_MAX_MIN), checkMinutes: num(env.CHECK_TIMEOUT_MIN),
    },
    nightLock: env.NIGHT_LOCK ?? '1-6',
    projects: old.projects,
  };
  parseRules(raw, 'migración');
  return raw as RulesInput; // recién validado
}

/** Reglas con todos los topes a la vista, para que el dueño vea qué puede cambiar. */
export function toFileText(input: RulesInput): string {
  const r = parseRules(input);
  const full: RulesInput = {
    version: 1,
    business: r.business,
    root: r.root,
    extraRoots: r.extraRoots,
    baseBranch: r.baseBranch,
    protectedBranches: r.protectedBranches,
    rules: input.rules ?? [],
    guidelines: r.guidelines,
    verifyScripts: r.verifyScripts,
    checks: r.checks,
    limits: r.limits,
    nightLock: input.nightLock ?? '1-6',
    projects: input.projects ?? [],
  };
  return `${JSON.stringify(full, null, 2)}\n`;
}
