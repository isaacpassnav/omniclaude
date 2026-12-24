/**
 * /merge: integra la rama de trabajo en la base. Lo ejecuta el bot por orden del dueño, nunca Claude.
 * El commit de merge se arma sin cambiar de rama ni tocar los archivos, y el push nunca es forzado:
 * si alguien movió la base entretanto, git lo rechaza.
 */
import { isProtectedBranch } from '../policy/branches.js';
import { runGit } from '../system/git.js';
import type { Project } from './registry.js';

/** El merge no se puede hacer; el mensaje es para el dueño. */
export class MergeError extends Error {
  override readonly name = 'MergeError';
}

/** Lo que entraría a la base. Queda fijado a commits exactos. */
export interface MergePlan {
  branch: string;
  head: string;
  base: string;
  baseSha: string;
  commits: string[];
  files: string[];
  /** Archivos que cambian qué se verifica o cómo se despliega. */
  delicate: string[];
}

const DELICATE =
  /(^|\/)(package\.json|\.github\/.*|\.githooks\/.*|\.husky\/.*|(vitest|jest|eslint|playwright)\.config\.[a-z]+|turbo\.json|tsconfig[^/]*\.json)$/i;
const lines = (s: string): string[] => s.split('\n').filter(Boolean);

/** Comprueba que la rama se puede integrar y describe qué entraría. */
export async function planMerge(dir: string, project: Project, env: NodeJS.ProcessEnv): Promise<MergePlan> {
  const base = project.baseBranch;
  const branch = await runGit(dir, ['branch', '--show-current'], env);
  if (!branch) throw new MergeError('No estás en ninguna rama.');
  if (isProtectedBranch(branch, base, project.protectedBranches)) {
    throw new MergeError(`Estás en "${branch}", que es una rama protegida. Cambia a la rama de trabajo.`);
  }
  await assertClean(dir, env);

  const ref = `refs/remotes/origin/${base}`;
  await runGit(dir, ['fetch', 'origin', `+refs/heads/${base}:${ref}`], env, 60_000);
  const baseSha = await runGit(dir, ['rev-parse', '--verify', `${ref}^{commit}`], env);
  const head = await runGit(dir, ['rev-parse', '--verify', 'HEAD^{commit}'], env);
  const common = await runGit(dir, ['merge-base', baseSha, head], env);
  if (common !== baseSha) {
    throw new MergeError(`La rama no está al día con ${base}. Pídele a Claude que integre origin/${base} en su rama y repite /merge.`);
  }
  const commits = lines(await runGit(dir, ['log', '--format=%h %s', `${baseSha}..${head}`], env));
  if (commits.length === 0) throw new MergeError(`"${branch}" no tiene commits nuevos frente a ${base}.`);
  const files = lines(await runGit(dir, ['diff', '--name-only', '--no-renames', baseSha, head], env));
  return { branch, head, base, baseSha, commits, files, delicate: files.filter((f) => DELICATE.test(f)) };
}

/** Falla si la rama, el commit o los archivos cambiaron desde que se armó el plan. */
export async function assertUnchanged(dir: string, plan: MergePlan, env: NodeJS.ProcessEnv): Promise<void> {
  const head = await runGit(dir, ['rev-parse', 'HEAD'], env);
  const branch = await runGit(dir, ['branch', '--show-current'], env);
  if (head !== plan.head || branch !== plan.branch) throw new MergeError('La rama cambió mientras verificaba. Repite /merge.');
  await assertClean(dir, env);
}

/** Crea el commit de merge y lo sube a la base. Devuelve su SHA. */
export async function executeMerge(dir: string, plan: MergePlan, env: NodeJS.ProcessEnv): Promise<string> {
  await assertUnchanged(dir, plan, env);
  // La rama ya contiene la base: el resultado del merge es exactamente su árbol, el que se verificó.
  const sha = await runGit(
    dir,
    ['commit-tree', `${plan.head}^{tree}`, '-p', plan.baseSha, '-p', plan.head, '-m', `chore(merge): integra ${plan.branch}`],
    env,
  );
  await runGit(dir, ['push', 'origin', `${sha}:refs/heads/${plan.base}`], env, 300_000);
  return sha;
}

async function assertClean(dir: string, env: NodeJS.ProcessEnv): Promise<void> {
  const dirty = lines(await runGit(dir, ['status', '--porcelain'], env));
  if (dirty.length > 0) throw new MergeError(`Hay ${dirty.length} archivo(s) sin commit. Haz commit o descártalos y repite /merge.`);
}
