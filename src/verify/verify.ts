/** Verificación del proyecto: corre sus scripts de package.json (typecheck, lint, test). */
import { execFile, spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

const PackageJson = z.object({ scripts: z.record(z.string(), z.string()).optional() });

/** Resultado de un script. */
export interface CheckResult {
  script: string;
  ok: boolean;
  /** Final de la salida, para explicar el fallo. */
  tail: string;
}

/** Scripts de `wanted` que existen en el package.json del proyecto. */
export function availableChecks(root: string, wanted: readonly string[]): string[] {
  const file = join(root, 'package.json');
  if (!existsSync(file)) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return []; // package.json roto: no hay scripts que correr
  }
  const parsed = PackageJson.safeParse(raw);
  const scripts = parsed.success ? (parsed.data.scripts ?? {}) : {};
  return wanted.filter((s) => /^[\w:-]+$/.test(s) && Object.hasOwn(scripts, s));
}

/** Gestor de paquetes según el lockfile. */
export function packageManager(root: string): 'pnpm' | 'yarn' | 'npm' {
  if (existsSync(join(root, 'pnpm-lock.yaml'))) return 'pnpm';
  if (existsSync(join(root, 'yarn.lock'))) return 'yarn';
  return 'npm';
}

/** Corre los scripts en orden. No se detiene en el primer fallo. */
export async function runChecks(
  root: string,
  scripts: readonly string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  for (const script of scripts) {
    if (signal?.aborted) break;
    results.push(await runOne(root, script, env, timeoutMs, signal));
  }
  return results;
}

function runOne(root: string, script: string, env: NodeJS.ProcessEnv, timeoutMs: number, signal?: AbortSignal): Promise<CheckResult> {
  return new Promise((done) => {
    let out = '';
    let note = '';
    // `script` ya pasó por availableChecks: solo letras, números, "_", ":" y "-".
    const child = spawn('cmd.exe', ['/d', '/s', '/c', `${packageManager(root)} run ${script}`], {
      cwd: root,
      env: { ...env, CI: '1' },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const collect = (d: Buffer): void => {
      out = (out + d.toString('utf8')).slice(-20_000);
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    const kill = (why: string): void => {
      note = why;
      if (child.pid !== undefined) execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => undefined);
    };
    const timer = setTimeout(() => {
      kill(`Superó ${Math.round(timeoutMs / 60_000)} min.`);
    }, timeoutMs);
    const onAbort = (): void => {
      kill('Cancelado.');
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    const finish = (ok: boolean, extra: string): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      // eslint-disable-next-line no-control-regex -- quita colores ANSI
      const clean = out.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '').trim();
      done({ script, ok, tail: [clean.slice(-1500), extra].filter(Boolean).join('\n') });
    };
    child.on('error', (err) => {
      finish(false, err.message);
    });
    child.on('close', (code) => {
      finish(code === 0 && !note, note);
    });
  });
}
