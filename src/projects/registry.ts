/** Proyectos conocidos, con las reglas generales y las suyas ya combinadas. */
import { win32 } from 'node:path';
import { ConfigError } from '../config/errors.js';
import { isInside } from '../policy/paths.js';
import type { ExtraRule } from '../policy/types.js';
import { DEFAULT_WORK_BRANCH, type Rules } from '../rules/rules.js';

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

/** Proyectos registrados y reglas generales para las carpetas sin registrar. */
export class ProjectRegistry {
  readonly projects: readonly Project[];
  readonly extraRoots: readonly string[];
  private readonly root: string;

  /** Lanza {@link ConfigError} si hay proyectos repetidos o rutas fuera de las raíces. */
  constructor(private readonly rules: Rules) {
    this.root = win32.resolve(rules.root);
    this.extraRoots = rules.extraRoots.map((r) => win32.resolve(r));
    const allowed = [this.root, ...this.extraRoots];
    for (const r of allowed) {
      if (win32.parse(r).root === r) throw new ConfigError(`root y extraRoots no pueden ser un disco entero (${r}).`);
    }
    const seen = new Set<string>();
    this.projects = rules.projects.map((p): Project => {
      if (!this.isAllowed(p.path)) throw new ConfigError(`El proyecto "${p.name}" está fuera de ${allowed.join(' y ')}.`);
      for (const key of [`n:${p.name.toLowerCase()}`, `p:${norm(p.path)}`]) {
        if (seen.has(key)) throw new ConfigError(`Proyecto repetido en las reglas: ${p.name}.`);
        seen.add(key);
      }
      const base = p.baseBranch ?? rules.baseBranch;
      return {
        name: p.name,
        path: win32.resolve(p.path),
        baseBranch: base,
        // Si el proyecto usa otra base, la general sigue protegida: un proyecto no relaja lo general.
        protectedBranches: [...new Set([rules.baseBranch, ...rules.protectedBranches, ...p.protectedBranches])].filter((b) => b !== base),
        workBranch: p.workBranch,
        verifyScripts: p.verifyScripts ?? rules.verifyScripts,
        checks: p.checks ?? rules.checks,
        rules: [...rules.rules, ...p.rules],
        allowMerge: p.allowMerge,
        openWithoutCode: p.openWithoutCode,
        registered: true,
      };
    });
  }

  /** ¿La carpeta está en un lugar que el dueño autorizó? */
  isAllowed(dir: string): boolean {
    return [this.root, ...this.extraRoots].some((r) => isInside(dir, r));
  }

  /** Busca por nombre registrado, sin distinguir mayúsculas. */
  byName(name: string): Project | null {
    return this.projects.find((p) => p.name.toLowerCase() === name.toLowerCase()) ?? null;
  }

  /** Proyecto de una carpeta; si no está registrada, usa las reglas generales. */
  forPath(path: string): Project {
    const { rules } = this;
    return (
      this.projects.find((p) => norm(p.path) === norm(path)) ?? {
        name: win32.basename(path),
        path,
        baseBranch: rules.baseBranch,
        protectedBranches: rules.protectedBranches,
        workBranch: DEFAULT_WORK_BRANCH,
        verifyScripts: rules.verifyScripts,
        checks: rules.checks,
        rules: rules.rules,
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
