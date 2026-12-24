/**
 * Hook pre-push que impide a Claude subir a ramas protegidas aunque el motor de políticas fallara.
 * Solo actúa con OMNICLAUDE=1 (el entorno de Claude): el dueño y /merge no se ven afectados.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { isInside } from '../policy/paths.js';
import { runGit } from '../system/git.js';

const MARKER = '# omniclaude:pre-push';

/** installed = recién puesto o actualizado; present = ya protegido; foreign = hay hooks ajenos sin este bloqueo. */
export type PushGuardStatus = 'installed' | 'present' | 'foreign';

/** Texto del hook para esas ramas (admiten "*"). */
export function pushGuardScript(branches: readonly string[]): string {
  const quote = (s: string): string => (s ? `'${s.replaceAll("'", "'\\''")}'` : '');
  const patterns = branches.map((b) => b.split('*').map(quote).join('*')).join('|');
  return `#!/bin/sh
${MARKER} (lo genera el bot; no lo edites)
[ "$OMNICLAUDE" = "1" ] || exit 0
while read -r _ref _sha remote_ref _remote_sha; do
  case "\${remote_ref#refs/heads/}" in
    ${patterns})
      echo "pre-push: BLOQUEADO: Claude no puede subir a \${remote_ref#refs/heads/}." >&2
      exit 1
      ;;
  esac
done
exit 0
`;
}

/** Instala el hook si el repo no tiene ninguno. Nunca modifica un hook ajeno ni la carpeta de `core.hooksPath`. */
export async function ensurePushGuard(repo: string, branches: readonly string[], env: NodeJS.ProcessEnv): Promise<PushGuardStatus> {
  const hook = resolve(repo, await runGit(repo, ['rev-parse', '--git-path', 'hooks/pre-push'], env));
  const gitDir = resolve(repo, await runGit(repo, ['rev-parse', '--git-common-dir'], env));
  const script = pushGuardScript(branches);
  if (existsSync(hook)) {
    const current = readFileSync(hook, 'utf8');
    if (current === script) return 'present';
    if (!current.includes(MARKER)) return current.includes('OMNICLAUDE') ? 'present' : 'foreign';
  } else if (!isInside(hook, gitDir)) {
    return 'foreign'; // core.hooksPath apunta a una carpeta del proyecto o del sistema
  }
  mkdirSync(dirname(hook), { recursive: true });
  writeFileSync(hook, script, { mode: 0o755 });
  return 'installed';
}
