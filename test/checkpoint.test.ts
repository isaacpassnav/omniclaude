import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { backupFile, CheckpointStore } from '../src/checkpoint/checkpoint.js';
import { TurnGuard } from '../src/checkpoint/turnGuard.js';
import { availableChecks, runChecks } from '../src/verify/verify.js';

let root = '';
const git = (...args: string[]): string => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
const put = (name: string, text: string): void => {
  writeFileSync(join(root, name), text);
};
const read = (name: string): string => readFileSync(join(root, name), 'utf8');
const signal = new AbortController().signal;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omni-test-'));
  git('init', '-q', '-b', 'feat/x');
  git('config', 'user.name', 'test');
  git('config', 'user.email', 'test@localhost');
  git('config', 'core.autocrlf', 'false');
  put('a.txt', 'uno\n');
  put('.gitignore', 'ignorado/\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'inicio');
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

describe('CheckpointStore', () => {
  it('restaura modificados, borrados y nuevos, incluso sin commit', async () => {
    const store = new CheckpointStore(root);
    put('a.txt', 'sin commit\n');
    put('ñandú 🚀.txt', 'nuevo sin versionar\n');
    const cp = await store.create('antes');

    put('a.txt', 'roto\n');
    rmSync(join(root, 'ñandú 🚀.txt'));
    mkdirSync(join(root, 'sub'));
    put('sub/extra.txt', 'sobra\n');
    expect((await store.preview(cp)).map((c) => c.action).sort()).toEqual(['delete', 'restore', 'restore']);

    await store.restore(cp);
    expect(read('a.txt')).toBe('sin commit\n');
    expect(read('ñandú 🚀.txt')).toBe('nuevo sin versionar\n');
    expect(existsSync(join(root, 'sub/extra.txt'))).toBe(false);
  });

  it('no toca rama, historial ni staging', async () => {
    const store = new CheckpointStore(root);
    put('staged.txt', 'x\n');
    git('add', 'staged.txt');
    const before = [git('rev-parse', 'HEAD'), git('branch', '--list'), git('diff', '--cached', '--name-only')];
    const cp = await store.create('uno');
    put('a.txt', 'dos\n');
    await store.restore(cp);
    expect([git('rev-parse', 'HEAD'), git('branch', '--list'), git('diff', '--cached', '--name-only')]).toEqual(before);
    expect(git('log', '--oneline').trim().split('\n')).toHaveLength(1);
  });

  it('la vuelta atrás se puede deshacer', async () => {
    const store = new CheckpointStore(root);
    const cp = await store.create('uno');
    put('a.txt', 'trabajo valioso\n');
    const { before } = await store.restore(cp);
    expect(read('a.txt')).toBe('uno\n');
    await store.restore(before);
    expect(read('a.txt')).toBe('trabajo valioso\n');
  });

  it('nunca guarda ni borra secretos o ignorados', async () => {
    const store = new CheckpointStore(root);
    const cp = await store.create('sin env');
    put('.env', 'X=1\n'); // sin ignorar en .gitignore
    mkdirSync(join(root, 'ignorado'));
    put('ignorado/dato.txt', 'y\n');
    put('b.txt', 'b\n');
    const next = await store.create('con env');
    expect(git('ls-tree', '-r', '--name-only', next.sha)).not.toContain('.env');
    await store.restore(cp);
    expect(existsSync(join(root, '.env'))).toBe(true);
    expect(existsSync(join(root, 'ignorado/dato.txt'))).toBe(true);
    expect(existsSync(join(root, 'b.txt'))).toBe(false);
  });

  it('no duplica si nada cambió y respeta el máximo', async () => {
    const store = new CheckpointStore(root, 3);
    const first = await store.create('a');
    expect((await store.create('b')).id).toBe(first.id);
    for (let i = 0; i < 5; i++) {
      put('a.txt', `${i}\n`);
      await store.create(`n${i}`);
    }
    const list = await store.list();
    expect(list.map((c) => c.label)).toEqual(['n4', 'n3', 'n2']);
    expect(list[0]?.branch).toBe('feat/x');
  });

  it('solo admite la raíz de un repo', async () => {
    mkdirSync(join(root, 'sub'));
    expect(await new CheckpointStore(root).isSupported()).toBe(true);
    expect(await new CheckpointStore(join(root, 'sub')).isSupported()).toBe(false);
  });

  it('copia un archivo de fuera de git antes de tocarlo', async () => {
    const copy = await backupFile(join(root, 'a.txt'), join(root, 'copias'));
    expect(copy && readFileSync(copy, 'utf8')).toBe('uno\n');
    expect(await backupFile(join(root, 'no-existe'), join(root, 'copias'))).toBeNull();
  });
});

describe('TurnGuard', () => {
  const guardWith = (oks: boolean[]): TurnGuard => {
    const guard = new TurnGuard(new CheckpointStore(root), (scripts) =>
      Promise.resolve(scripts.map((script) => ({ script, ok: oks.shift() ?? true, tail: '' }))),
    );
    guard.baseline = ['test'];
    return guard;
  };

  it('pide corregir al primer fallo y restaura al segundo', async () => {
    const guard = guardWith([false, false]);
    await guard.beforeEffect('editar', false);
    put('a.txt', 'roto\n');
    expect((await guard.finish(signal)).kind).toBe('retry');
    expect(read('a.txt')).toBe('roto\n');
    put('a.txt', 'más roto\n');
    expect((await guard.finish(signal)).kind).toBe('rolledBack');
    expect(read('a.txt')).toBe('uno\n');
  });

  it('en verde deja los cambios', async () => {
    const guard = guardWith([false, true]);
    await guard.beforeEffect('editar', false);
    put('a.txt', 'bien\n');
    expect((await guard.finish(signal)).kind).toBe('retry');
    expect((await guard.finish(signal)).kind).toBe('ok');
    expect(read('a.txt')).toBe('bien\n');
    expect(guard.turnStart).toBeNull();
  });

  it('si cambió la rama no restaura solo', async () => {
    const guard = guardWith([false, false]);
    await guard.beforeEffect('editar', false);
    git('switch', '-q', '-c', 'feat/otra');
    put('a.txt', 'roto\n');
    await guard.finish(signal);
    expect((await guard.finish(signal)).kind).toBe('branchChanged');
    expect(read('a.txt')).toBe('roto\n');
  });

  it('sin cambios no verifica', async () => {
    const guard = guardWith([false]);
    await guard.beforeEffect('x', false);
    expect((await guard.finish(signal)).kind).toBe('unchanged');
  });
});

describe('verificación', () => {
  it('solo corre scripts que existen y reporta el fallo', async () => {
    put('package.json', JSON.stringify({ scripts: { test: 'node -e "console.log(\'falla aqui\');process.exit(1)"', lint: 'node -e "0"' } }));
    const scripts = availableChecks(root, ['typecheck', 'lint', 'test', 'x & calc']);
    expect(scripts).toEqual(['lint', 'test']);
    const res = await runChecks(root, scripts, process.env, 60_000);
    expect(res.map((r) => r.ok)).toEqual([true, false]);
    expect(res[1]?.tail).toContain('falla aqui');
  }, 60_000);

  it('corta un script que se cuelga', async () => {
    put('package.json', JSON.stringify({ scripts: { test: 'node -e "setInterval(()=>{},1000)"' } }));
    const [r] = await runChecks(root, ['test'], process.env, 3000);
    expect(r?.ok).toBe(false);
  }, 60_000);
});
