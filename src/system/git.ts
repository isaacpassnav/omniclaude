/** Git ejecutado por el propio bot (no por Claude). */
import { execFile } from 'node:child_process';

/** Fallo de un comando de git, con lo que escribió en stderr. */
export class GitError extends Error {
  override readonly name = 'GitError';
}

/**
 * Corre git en `cwd` y devuelve stdout sin espacios al final. Lanza {@link GitError}.
 * @param env entorno sin los secretos del bot: git puede ejecutar hooks del proyecto.
 */
export function runGit(cwd: string, args: readonly string[], env: NodeJS.ProcessEnv, timeoutMs = 30_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      ['-c', 'http.sslBackend=schannel', '-c', 'core.quotepath=false', '-C', cwd, ...args],
      { env: { ...env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' }, encoding: 'utf8', timeout: timeoutMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) reject(new GitError(`git ${args[0] ?? ''} falló: ${stderr.trim().slice(-600) || err.message}`));
        else resolve(stdout.trimEnd());
      },
    );
  });
}
