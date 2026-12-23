import path from 'node:path';
import os from 'node:os';

const win = path.win32;

/**
 * Normaliza una ruta (estilo Windows, Git Bash `/d/...`, `~`) y la resuelve contra `cwd`.
 * Siempre devuelve una ruta absoluta estilo Windows.
 */
export function resolvePath(p: string, cwd: string): string {
  let s = p.trim();
  if (s.startsWith('~')) s = os.homedir() + s.slice(1);
  const gitBash = /^\/([a-zA-Z])(\/|$)(.*)$/.exec(s);
  if (gitBash) s = `${gitBash[1]?.toUpperCase() ?? ''}:\\${gitBash[3] ?? ''}`;
  s = s.replace(/\//g, '\\');
  return win.resolve(cwd, s);
}

/** Indica si `target` está dentro de `root` (o es la misma carpeta). Sin distinguir mayúsculas. */
export function isInside(target: string, root: string): boolean {
  const rel = win.relative(root.toLowerCase(), target.toLowerCase());
  return rel === '' || (!rel.startsWith('..') && !win.isAbsolute(rel));
}

/** Rutas especiales que no son archivos reales. */
export function isNullDevice(p: string): boolean {
  return /^(\/dev\/null|nul|\$null)$/i.test(p.trim());
}

/** Heurística: ¿el argumento parece una ruta? (y no una opción, patrón o URL). */
export function looksLikePath(arg: string): boolean {
  if (!arg || arg.startsWith('-') || /^[a-z][a-z0-9+.-]*:\/\//i.test(arg)) return false;
  return /[\\/]/.test(arg) || arg.startsWith('.') || arg.startsWith('~') || /^[a-zA-Z]:/.test(arg);
}

const SENSITIVE_BASENAMES = [
  /^\.env(\..+)?$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i,
  /\.(pem|key|p12|pfx|keystore|jks)$/i,
  /^\.?credentials(\.json)?$/i,
  /^\.netrc$/i,
  /^\.git-credentials$/i,
  /^\.npmrc$/i,
  /^\.pypirc$/i,
];
const SAFE_ENV_EXAMPLES = /^\.env\.(example|sample|template|dist)$/i;
const SENSITIVE_DIRS = /[\\/](\.ssh|\.aws|\.gnupg|\.omniclaude|\.azure|\.kube|\.docker)([\\/]|$)/i;

/** Archivo con secretos: leerlo, escribirlo o copiarlo está prohibido. */
export function isSensitivePath(p: string): boolean {
  const base = p.replace(/^.*[\\/]/, '');
  if (SAFE_ENV_EXAMPLES.test(base)) return false;
  if (SENSITIVE_BASENAMES.some((re) => re.test(base))) return true;
  if (SENSITIVE_DIRS.test(p)) return true;
  return /[\\/]\.claude[\\/]\.credentials\.json$/i.test(p);
}

/** Archivos que protegen las reglas (hooks, settings): tocarlos siempre requiere permiso. */
export function isProtectionPath(p: string): boolean {
  return (
    /(^|[\\/])\.git([\\/]|$)/i.test(p) ||
    /(^|[\\/])\.githooks([\\/]|$)/i.test(p) ||
    /(^|[\\/])\.husky([\\/]|$)/i.test(p) ||
    /(^|[\\/])\.claude[\\/]settings(\.local)?\.json$/i.test(p)
  );
}
