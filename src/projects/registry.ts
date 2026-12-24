/**
 * Registro de proyectos (`.omniclaude/projects.json`). Solo lo edita el dueño en la laptop:
 * el motor prohíbe a Claude leer o escribir esa carpeta.
 */
import { existsSync, readFileSync } from 'node:fs';
import { win32 } from 'node:path';
import { z } from 'zod';
import { ConfigError } from '../config/env.js';
import { isInside } from '../policy/paths.js';
import type { ExtraRule } from '../policy/types.js';

const DEFAULT_WORK_BRANCH = 'omni/{fecha}-{tarea}';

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
  reason: z.string().min(1),
});

const ScriptName = z.string().regex(/^[\w:-]+$/, 'nombre de script inválido');

const ProjectSchema = z.strictObject({
  name: z.string().regex(/^[\w.-]+$/, 'usa solo letras, números, ".", "_" y "-"'),
  path: z.string().min(3),
  baseBranch: z.string().min(1).optional(),
  protectedBranches: z.array(z.string().min(1)).default([]),
  workBranch: z.string().regex(/^[\w./{}-]+$/, 'patrón de rama inválido').includes('{tarea}').default(DEFAULT_WORK_BRANCH),
  verifyScripts: z.array(ScriptName).optional(),
  checks: z.array(ScriptName).optional(),
  rules: z.array(RuleSchema).default([]),
  allowMerge: z.boolean().default(false),
  openWithoutCode: z.boolean().default(false),
});

const FileSchema = z.strictObject({
  /** Otras carpetas cuyos repos git se pueden abrir (con código). */
  extraRoots: z.array(z.string().min(3)).default([]),
  projects: z.array(ProjectSchema),
});

/** Proyecto con sus reglas ya resueltas. */
export interface Project {
  name: string;
  path: string;
  baseBranch: string;
  /** Ramas que se tratan como la base; admiten "*". */
  protectedBranches: readonly string[];
  /** Plantilla con {fecha} y {tarea}. */
  workBranch: string;
  verifyScripts: readonly string[];
  /** Scripts que corren en absoluto y antes de /merge. */
  checks: readonly string[];
  rules: readonly ExtraRule[];
  allowMerge: boolean;
  /** Se abre sin código TOTP. Solo para repos de prueba. */
  openWithoutCode: boolean;
  registered: boolean;
}

/** Valores generales para lo que un proyecto no define. */
export interface ProjectDefaults {
  root: string;
  baseBranch: string;
  verifyScripts: readonly string[];
  checks: readonly string[];
}

/** Proyectos conocidos y reglas generales para las carpetas sin registrar. */
export class ProjectRegistry {
  constructor(
    readonly projects: readonly Project[],
    private readonly defaults: ProjectDefaults,
    readonly extraRoots: readonly string[] = [],
  ) {}

  /** ¿La carpeta está en un lugar que el dueño autorizó? */
  isAllowed(dir: string): boolean {
    return [this.defaults.root, ...this.extraRoots].some((r) => isInside(dir, r));
  }

  /** Lee y valida el archivo. Si no existe, el registro queda vacío; si es inválido, lanza {@link ConfigError}. */
  static load(file: string, defaults: ProjectDefaults): ProjectRegistry {
    if (!existsSync(file)) return new ProjectRegistry([], defaults);
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    } catch (err) {
      throw new ConfigError(`${file} no es JSON válido: ${err instanceof Error ? err.message : String(err)}`);
    }
    const parsed = FileSchema.safeParse(raw);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((i) => `- ${i.path.join('.')}: ${i.message}`).join('\n');
      throw new ConfigError(`Registro de proyectos inválido (${file}):\n${issues}`);
    }
    const extraRoots = parsed.data.extraRoots.map((r) => win32.resolve(r));
    for (const r of extraRoots) {
      if (win32.parse(r).root === r) throw new ConfigError(`extraRoots no puede ser un disco entero (${r}).`);
    }
    const allowed = [defaults.root, ...extraRoots];
    const seen = new Set<string>();
    const projects = parsed.data.projects.map((p): Project => {
      if (!allowed.some((r) => isInside(p.path, r))) throw new ConfigError(`El proyecto "${p.name}" está fuera de ${allowed.join(' y ')}.`);
      for (const key of [`n:${p.name.toLowerCase()}`, `p:${norm(p.path)}`]) {
        if (seen.has(key)) throw new ConfigError(`Proyecto repetido en el registro: ${p.name}.`);
        seen.add(key);
      }
      return {
        name: p.name,
        path: win32.resolve(p.path),
        baseBranch: p.baseBranch ?? defaults.baseBranch,
        protectedBranches: p.protectedBranches,
        workBranch: p.workBranch,
        verifyScripts: p.verifyScripts ?? defaults.verifyScripts,
        checks: p.checks ?? defaults.checks,
        rules: p.rules,
        allowMerge: p.allowMerge,
        openWithoutCode: p.openWithoutCode,
        registered: true,
      };
    });
    return new ProjectRegistry(projects, defaults, extraRoots);
  }

  /** Busca por nombre registrado, sin distinguir mayúsculas. */
  byName(name: string): Project | null {
    return this.projects.find((p) => p.name.toLowerCase() === name.toLowerCase()) ?? null;
  }

  /** Proyecto de una carpeta; si no está registrada, usa las reglas generales. */
  forPath(path: string): Project {
    return (
      this.projects.find((p) => norm(p.path) === norm(path)) ?? {
        name: win32.basename(path),
        path,
        baseBranch: this.defaults.baseBranch,
        protectedBranches: [],
        workBranch: DEFAULT_WORK_BRANCH,
        verifyScripts: this.defaults.verifyScripts,
        checks: this.defaults.checks,
        rules: [],
        allowMerge: false,
        openWithoutCode: false,
        registered: false,
      }
    );
  }
}

function norm(p: string): string {
  return win32.resolve(p).toLowerCase();
}
