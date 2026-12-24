/** Worktrees para trabajar aparte cuando el repo tiene cambios sin commit. El bot nunca los borra. */
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { runGit } from '../system/git.js';
import type { Project } from './registry.js';

/** Convierte una tarea en un trozo corto y válido para un nombre de rama. */
export function slug(task: string): string {
  const s = task
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+/, '')
    .slice(0, 40)
    .replace(/-+$/, '');
  return s || 'trabajo';
}

/** Nombre de rama según la plantilla del proyecto. */
export function workBranchName(template: string, task: string, now = new Date()): string {
  const pad = (n: number): string => String(n).padStart(2, '0');
  const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  return template.replaceAll('{fecha}', date).replaceAll('{tarea}', slug(task));
}

/** Crea un worktree con una rama nueva desde la base (la remota, si se puede actualizar). */
export async function createWorktree(
  project: Project,
  root: string,
  task: string,
  env: NodeJS.ProcessEnv,
): Promise<{ dir: string; branch: string; from: string }> {
  const { path, baseBranch } = project;
  const remoteRef = `refs/remotes/origin/${baseBranch}`;
  // Sin red o sin remoto se usa lo que haya en local; `from` le dice al dueño de dónde salió.
  await runGit(path, ['fetch', 'origin', `+refs/heads/${baseBranch}:${remoteRef}`], env).catch(() => '');
  const exists = (ref: string): Promise<boolean> =>
    runGit(path, ['rev-parse', '--verify', '-q', ref], env).then(
      () => true,
      () => false,
    );
  const from = (await exists(remoteRef)) ? `origin/${baseBranch}` : baseBranch;

  const wanted = workBranchName(project.workBranch, task);
  const parent = join(root, '.worktrees');
  mkdirSync(parent, { recursive: true });
  for (let i = 1; ; i++) {
    const branch = i === 1 ? wanted : `${wanted}-${i}`;
    const dir = join(parent, `${project.name}--${branch.replace(/[^\w.-]+/g, '-')}`);
    if (existsSync(dir) || (await exists(`refs/heads/${branch}`))) continue;
    await runGit(path, ['worktree', 'add', '--no-track', '-b', branch, dir, from], env, 120_000);
    return { dir, branch, from };
  }
}
