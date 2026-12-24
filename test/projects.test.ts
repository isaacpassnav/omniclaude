import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { evaluate } from '../src/policy/engine.js';
import { isProtectedBranch } from '../src/policy/branches.js';
import type { PolicyContext } from '../src/policy/types.js';
import { executeMerge, planMerge } from '../src/projects/merge.js';
import { ensurePushGuard } from '../src/projects/pushGuard.js';
import { ProjectRegistry } from '../src/projects/registry.js';
import { parseRules } from '../src/rules/rules.js';
import { createWorktree, slug, workBranchName } from '../src/projects/worktree.js';

let root = '';
let repo = '';
let remote = '';
const env = process.env;
const git = (dir: string, ...args: string[]): string =>
  execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const put = (name: string, text: string): void => {
  writeFileSync(join(repo, name), text);
};
const commit = (msg: string): void => {
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', msg);
};
const load = (over: object): ProjectRegistry =>
  new ProjectRegistry(parseRules({ version: 1, business: { name: 'x', description: 'x' }, root, baseBranch: 'main', verifyScripts: ['test'], checks: ['test'], ...over }));

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omni-proj-')));
  repo = join(root, 'app');
  remote = join(root, 'remote.git');
  mkdirSync(repo);
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 'test');
  git(repo, 'config', 'user.email', 'test@localhost');
  git(repo, 'config', 'core.autocrlf', 'false');
  put('a.txt', 'uno\n');
  commit('inicio');
  git(repo, 'remote', 'add', 'origin', remote);
  git(repo, 'push', '-q', 'origin', 'main');
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

describe('registro de proyectos', () => {
  it('sin registrar usa las reglas generales y /merge queda apagado', () => {
    const p = load({}).forPath(repo);
    expect(p).toMatchObject({ name: 'app', baseBranch: 'main', allowMerge: false, openWithoutCode: false, registered: false });
  });

  it('completa los valores por defecto', () => {
    const reg = load({ projects: [{ name: 'App', path: repo }] });
    expect(reg.byName('app')).toMatchObject({ allowMerge: false, openWithoutCode: false, checks: ['test'], registered: true });
    expect(reg.forPath(repo.toUpperCase()).name).toBe('App');
  });

  it.each([
    ['regla que relaja', { projects: [{ name: 'a', path: 'X', rules: [{ match: 'x', action: 'allow', reason: 'r' }] }] }],
    ['clave desconocida', { projects: [{ name: 'a', path: 'X', allowMerg: true }] }],
    ['regex inválida', { projects: [{ name: 'a', path: 'X', rules: [{ match: '(', action: 'ask', reason: 'r' }] }] }],
  ])('rechaza: %s', (_n, content) => {
    expect(() => load(content)).toThrow(/Reglas inválidas/);
  });

  it('rechaza repetidos y rutas fuera de la raíz', () => {
    expect(() => load({ projects: [{ name: 'a', path: repo }, { name: 'b', path: repo }] })).toThrow(/repetido/);
    expect(() => load({ projects: [{ name: 'a', path: 'C:\\Windows' }] })).toThrow(/fuera/);
    expect(() => load({ extraRoots: ['C:/'], projects: [] })).toThrow(/disco entero/);
    const reg = load({ extraRoots: ['C:/Users/x/Desktop'], projects: [] });
    expect(reg.isAllowed('C:\\Users\\x\\Desktop\\curso')).toBe(true);
    expect(reg.isAllowed('C:\\Users\\x\\Documents')).toBe(false);
  });
});

describe('reglas generales', () => {
  it('se suman a las del proyecto y también valen sin registrar', () => {
    const rule = (reason: string): object => ({ match: reason, action: 'deny', reason });
    const reg = load({ protectedBranches: ['release/*'], rules: [rule('general')], projects: [{ name: 'app', path: repo, baseBranch: 'dev', protectedBranches: ['qa'], rules: [rule('propia')] }] });
    const p = reg.forPath(repo);
    expect(p.rules.map((r) => r.reason)).toEqual(['general', 'propia']);
    expect(p.baseBranch).toBe('dev');
    expect(p.protectedBranches).toEqual(['main', 'release/*', 'qa']);
    expect(reg.forPath(join(root, 'otro'))).toMatchObject({ protectedBranches: ['release/*'], rules: [{ reason: 'general' }] });
  });
});

describe('ramas protegidas y reglas extra', () => {
  const ctx = (branch: string): PolicyContext => ({
    level: 'absoluto', projectRoot: 'D:\\workDev\\medex', currentBranch: branch, baseBranch: 'main',
    protectedBranches: ['dev', 'release/*'], verifyScripts: ['test'],
    extraRules: [
      { match: /prisma\s+migrate/i, action: 'deny', reason: 'migraciones' },
      { match: /\/infra\//i, action: 'ask', reason: 'infraestructura' },
    ],
  });
  const bash = (command: string, branch = 'omni/x') => evaluate('Bash', { command }, ctx(branch));

  it('los patrones no se pasan de largo', () => {
    expect(isProtectedBranch('release/aud-1', 'main', ['release/*'])).toBe(true);
    expect(isProtectedBranch('refs/heads/dev', 'main', ['dev'])).toBe(true);
    expect(isProtectedBranch('develop', 'main', ['dev'])).toBe(false);
    expect(isProtectedBranch('omni/release/x', 'main', ['release/*'])).toBe(false);
  });

  it.each(['git push origin dev', 'git push origin omni/x:release/1', 'git push origin HEAD:refs/heads/dev', 'git checkout dev && git merge omni/x', 'git checkout dev && git push'])(
    'prohíbe: %s', (cmd) => {
      expect(bash(cmd).kind).toBe('deny');
    });
  it('prohíbe push de HEAD estando en una protegida', () => {
    expect(bash('git push origin HEAD', 'release/1').kind).toBe('deny');
  });
  it('permite push de la rama de trabajo y pregunta al hacer commit en una protegida', () => {
    expect(bash('git push origin omni/x').kind).toBe('allow');
    expect(bash('git commit -m x', 'dev').kind).toBe('ask');
  });
  it('las reglas extra endurecen y no relajan lo prohibido', () => {
    expect(bash('pnpm prisma migrate dev').kind).toBe('deny');
    expect(evaluate('Edit', { file_path: 'infra\\main.tf' }, ctx('omni/x'))).toMatchObject({ kind: 'ask', sensitive: true });
    expect(bash('cat infra/.env').kind).toBe('deny');
  });
});

describe('worktree', () => {
  it('nombra la rama con fecha y tarea', () => {
    expect(slug('  Añadir ñandú: ¡validación de sesión!  ')).toBe('anadir-nandu-validacion-de-sesion');
    expect(slug('🚀')).toBe('trabajo');
    expect(workBranchName('omni/{fecha}-{tarea}', 'Login', new Date(2026, 11, 3))).toBe('omni/2026-12-03-login');
  });

  it('parte de la base remota, no toca los cambios sin commit y no repite nombres', async () => {
    put('a.txt', 'cambio mío\n');
    const project = load({}).forPath(repo);
    const one = await createWorktree(project, root, 'login', env);
    const two = await createWorktree(project, root, 'login', env);
    expect(one.from).toBe('origin/main');
    expect(readFileSync(join(one.dir, 'a.txt'), 'utf8')).toBe('uno\n');
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('cambio mío\n');
    expect(two.branch).toBe(`${one.branch}-2`);
    expect(existsSync(two.dir)).toBe(true);
  });
});

describe('protección de push', () => {
  const push = (dir: string, target: string, omniclaude: boolean): boolean => {
    try {
      execFileSync('git', ['-C', dir, 'push', '-q', 'origin', `HEAD:refs/heads/${target}`], { stdio: 'pipe', env: { ...env, OMNICLAUDE: omniclaude ? '1' : '0' } });
      return true;
    } catch {
      return false;
    }
  };
  const branches = ['main', 'release/*'];

  it('frena solo a Claude y solo en ramas protegidas, también en un worktree', async () => {
    expect(await ensurePushGuard(repo, branches, env)).toBe('installed');
    expect(await ensurePushGuard(repo, branches, env)).toBe('present');
    put('b.txt', 'dos');
    commit('feat: b');
    expect(push(repo, 'main', true)).toBe(false);
    expect(push(repo, 'release/a/b', true)).toBe(false);
    expect(push(repo, 'omni/x', true)).toBe(true);
    const wt = join(root, 'wt');
    git(repo, 'worktree', 'add', '-q', '-b', 'omni/y', wt);
    expect(await ensurePushGuard(wt, branches, env)).toBe('present');
    expect(push(wt, 'main', true)).toBe(false);
    expect(push(repo, 'main', false)).toBe(true);
  });

  it('actualiza su propio hook si cambian las ramas', async () => {
    await ensurePushGuard(repo, ['main'], env);
    expect(await ensurePushGuard(repo, branches, env)).toBe('installed');
    expect(push(repo, 'release/1', true)).toBe(false);
  });

  it('no toca hooks ajenos ni carpetas de core.hooksPath', async () => {
    const hook = join(repo, '.git', 'hooks', 'pre-push');
    mkdirSync(join(repo, '.git', 'hooks'), { recursive: true });
    writeFileSync(hook, '#!/bin/sh\nexit 0\n');
    chmodSync(hook, 0o755);
    expect(await ensurePushGuard(repo, branches, env)).toBe('foreign');
    expect(readFileSync(hook, 'utf8')).toBe('#!/bin/sh\nexit 0\n');
    mkdirSync(join(repo, '.githooks'));
    git(repo, 'config', 'core.hooksPath', '.githooks');
    expect(await ensurePushGuard(repo, branches, env)).toBe('foreign');
    expect(existsSync(join(repo, '.githooks', 'pre-push'))).toBe(false);
  });
});

describe('/merge', () => {
  const project = () => load({}).forPath(repo);
  const remoteMain = (): string => git(remote, 'rev-parse', 'main');
  beforeEach(() => {
    git(repo, 'checkout', '-q', '-b', 'omni/x');
    put('b.txt', 'dos\n');
    put('package.json', '{}\n');
    commit('feat: b');
  });

  it('sube un commit de merge sin cambiar de rama ni tocar main local', async () => {
    const before = remoteMain();
    const localMain = git(repo, 'rev-parse', 'main');
    const plan = await planMerge(repo, project(), env);
    expect(plan.commits).toHaveLength(1);
    expect(plan.delicate).toEqual(['package.json']);
    const sha = await executeMerge(repo, plan, env);
    expect(remoteMain()).toBe(sha);
    expect(git(remote, 'log', '-1', '--format=%P', 'main')).toBe(`${before} ${plan.head}`);
    expect(git(remote, 'diff', '--stat', 'main', plan.head)).toBe('');
    expect(git(repo, 'branch', '--show-current')).toBe('omni/x');
    expect(git(repo, 'rev-parse', 'main')).toBe(localMain);
  });

  it('rechaza cambios sin commit, rama protegida y rama atrasada', async () => {
    put('c.txt', 'suelto');
    await expect(planMerge(repo, project(), env)).rejects.toThrow(/sin commit/);
    rmSync(join(repo, 'c.txt'));
    git(repo, 'checkout', '-q', 'main');
    await expect(planMerge(repo, project(), env)).rejects.toThrow(/protegida/);
    put('d.txt', 'otro');
    commit('fix: d');
    git(repo, 'push', '-q', 'origin', 'main');
    git(repo, 'checkout', '-q', 'omni/x');
    await expect(planMerge(repo, project(), env)).rejects.toThrow(/no está al día/);
  });

  it('no sube nada si la rama o la base cambian después de verificar', async () => {
    const plan = await planMerge(repo, project(), env);
    put('b.txt', 'colado\n');
    commit('feat: colado');
    await expect(executeMerge(repo, plan, env)).rejects.toThrow(/cambió/);

    const fresh = await planMerge(repo, project(), env);
    git(repo, 'checkout', '-q', 'main');
    put('e.txt', 'de otra persona');
    commit('fix: e');
    git(repo, 'push', '-q', 'origin', 'main');
    git(repo, 'checkout', '-q', 'omni/x');
    const before = remoteMain();
    await expect(executeMerge(repo, fresh, env)).rejects.toThrow(/push falló/);
    expect(remoteMain()).toBe(before);
  });
});
