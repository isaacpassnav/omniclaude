/**
 * Motor de políticas de omniclaude (BRIEF §3.3 y §3.4).
 * Función pura: (herramienta, input, contexto) → allow | ask | deny. Sin E/S.
 * Lo prohibido se niega en cualquier nivel y no se puede aprobar desde Telegram.
 */
import type { ActionClass, Decision, Level, PolicyContext } from './types.js';
import { commandName, parseCommand, type Segment, type ShellKind } from './shell.js';
import { isProtectedBranch } from './branches.js';
import { isInside, isNullDevice, isProtectionPath, isSensitivePath, looksLikePath, resolvePath } from './paths.js';

interface Verdict {
  cls: ActionClass;
  reason: string;
}

const RANK: Record<ActionClass, number> = {
  read: 0,
  verify: 1,
  localWrite: 2,
  networkRead: 3,
  runCode: 4,
  deps: 5,
  destructive: 6,
  pushWork: 7,
  baseWrite: 8,
  unknown: 9,
  sensitive: 10,
  forbidden: 11,
};

/** Qué hace cada nivel con cada clase (excepto sensitive/forbidden, que son fijos). */
const MATRIX: Record<Level, Record<Exclude<ActionClass, 'sensitive' | 'forbidden'>, 'allow' | 'ask'>> = {
  basico: {
    read: 'allow', verify: 'ask', localWrite: 'ask', networkRead: 'ask', runCode: 'ask',
    deps: 'ask', destructive: 'ask', pushWork: 'ask', baseWrite: 'ask', unknown: 'ask',
  },
  intermedio: {
    read: 'allow', verify: 'allow', localWrite: 'allow', networkRead: 'ask', runCode: 'ask',
    deps: 'ask', destructive: 'ask', pushWork: 'ask', baseWrite: 'ask', unknown: 'ask',
  },
  absoluto: {
    read: 'allow', verify: 'allow', localWrite: 'allow', networkRead: 'allow', runCode: 'allow',
    // La rama base y lo que no se pudo analizar se preguntan incluso aquí.
    deps: 'allow', destructive: 'allow', pushWork: 'allow', baseWrite: 'ask', unknown: 'ask',
  },
};

const v = (cls: ActionClass, reason: string): Verdict => ({ cls, reason });

/** Dentro del proyecto o de una carpeta extra permitida (memoria de Claude del proyecto). */
const isOwn = (abs: string, ctx: PolicyContext): boolean =>
  isInside(abs, ctx.projectRoot) || (ctx.extraDirs ?? []).some((d) => isInside(abs, d));
const worst = (a: Verdict, b: Verdict): Verdict => (RANK[b.cls] > RANK[a.cls] ? b : a);

/** Herramientas internas sin efectos fuera de la conversación. */
const META_TOOLS = new Set([
  'Agent', 'Task', 'Skill', 'TodoWrite', 'ToolSearch', 'EnterPlanMode', 'ExitPlanMode',
  'TaskOutput', 'TaskStop', 'TaskGet', 'TaskList', 'TaskCreate', 'TaskUpdate', 'AskUserQuestion',
  'ListMcpResourcesTool', 'ReadMcpResourceTool', 'SendMessage',
]);
const READ_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LS', 'NotebookRead']);
const WRITE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

/**
 * Evalúa una llamada a herramienta y devuelve la decisión para el nivel del contexto.
 * @param toolName nombre de la herramienta de Claude Code (Bash, Edit, Read...).
 * @param input argumentos de la herramienta tal como los manda Claude.
 */
export function evaluate(toolName: string, input: Record<string, unknown>, ctx: PolicyContext): Decision {
  return toDecision(worst(classifyTool(toolName, input, ctx), classifyExtra(input, ctx)), ctx);
}

/** Reglas del dueño (generales y del proyecto): se suman a las generales y nunca las relajan. */
function classifyExtra(input: Record<string, unknown>, ctx: PolicyContext): Verdict {
  let result = v('read', 'sin reglas extra');
  if (!ctx.extraRules?.length) return result;
  const command = str(input['command']);
  const paths = [str(input['file_path']), str(input['notebook_path']), str(input['path'])].filter((p) => p !== null);
  const subjects = [...(command ? [command] : []), ...paths.map((p) => resolvePath(p, ctx.projectRoot).replace(/\\/g, '/'))];
  for (const r of ctx.extraRules) {
    if (!subjects.some((s) => r.match.test(s))) continue;
    result = worst(result, v(r.action === 'deny' ? 'forbidden' : 'sensitive', `Regla del dueño: ${r.reason}`));
  }
  return result;
}

const isProtected = (branch: string | null, ctx: PolicyContext): boolean => isProtectedBranch(branch, ctx.baseBranch, ctx.protectedBranches);

function toDecision(verdict: Verdict, ctx: PolicyContext): Decision {
  if (verdict.cls === 'forbidden') return { kind: 'deny', reason: verdict.reason, action: verdict.cls };
  if (verdict.cls === 'sensitive') return { kind: 'ask', reason: verdict.reason, action: verdict.cls, sensitive: true };
  const action = MATRIX[ctx.level][verdict.cls];
  return action === 'allow'
    ? { kind: 'allow', reason: verdict.reason, action: verdict.cls }
    : { kind: 'ask', reason: verdict.reason, action: verdict.cls, sensitive: false };
}

const str = (x: unknown): string | null => (typeof x === 'string' && x.length > 0 ? x : null);

function classifyTool(toolName: string, input: Record<string, unknown>, ctx: PolicyContext): Verdict {
  if (META_TOOLS.has(toolName)) return v('read', 'herramienta interna');

  if (READ_TOOLS.has(toolName)) {
    const target = str(input['file_path']) ?? str(input['notebook_path']) ?? str(input['path']) ?? ctx.projectRoot;
    // Los globs negados ("!.env*") excluyen, no leen.
    // En Glob, `pattern` es una ruta; en Grep es el texto buscado (no se revisa como ruta).
    const globs = toolName === 'Glob' ? [str(input['pattern'])] : [str(input['glob'])];
    const extra = globs.filter((x): x is string => x !== null && !x.startsWith('!'));
    if ([target, ...extra].some((p) => isSensitivePath(p) || /\.env(\b|$)(?!\.example)/i.test(p))) {
      return v('forbidden', 'Leer secretos (.env, claves, credenciales) está prohibido.');
    }
    const abs = resolvePath(target, ctx.projectRoot);
    if (!isOwn(abs, ctx)) return v('sensitive', `Lectura fuera del proyecto: ${abs}`);
    return v('read', 'lectura dentro del proyecto');
  }

  if (WRITE_TOOLS.has(toolName)) {
    const target = str(input['file_path']) ?? str(input['notebook_path']);
    if (!target) return v('unknown', `${toolName} sin ruta reconocible`);
    return classifyWritePath(target, ctx.projectRoot, ctx, ctx.currentBranch);
  }

  if (toolName === 'Bash' || toolName === 'PowerShell') {
    const command = str(input['command']);
    if (!command) return v('unknown', 'comando vacío');
    return classifyCommand(command, toolName === 'Bash' ? 'bash' : 'powershell', ctx, 0);
  }

  if (toolName === 'WebFetch' || toolName === 'WebSearch') return v('networkRead', 'acceso a internet (lectura)');
  if (toolName.startsWith('mcp__')) return v('sensitive', `Herramienta externa MCP (${toolName}): puede tener efectos fuera de la laptop.`);
  return v('unknown', `herramienta desconocida: ${toolName}`);
}

function classifyWritePath(target: string, cwd: string, ctx: PolicyContext, branch: string | null): Verdict {
  if (isNullDevice(target)) return v('read', 'salida descartada');
  const abs = resolvePath(target, cwd);
  if (isSensitivePath(abs)) return v('forbidden', 'Escribir archivos de secretos (.env, claves) está prohibido.');
  if (!isOwn(abs, ctx)) return v('sensitive', `Escritura fuera del proyecto: ${abs}`);
  if (isProtectionPath(abs)) return v('sensitive', `Toca archivos que protegen las reglas (hooks/settings): ${abs}`);
  if (!isInside(abs, ctx.projectRoot)) return v('localWrite', `memoria de Claude del proyecto: ${abs}`);
  if (isProtected(branch, ctx)) {
    return v('baseWrite', `Edición directa en una rama protegida (${branch ?? ''}).`);
  }
  return v('localWrite', `edición dentro del proyecto: ${abs}`);
}

// ---------------------------------------------------------------------------
// Comandos de shell
// ---------------------------------------------------------------------------

/** Reglas sobre el texto completo, antes de tokenizar (difíciles de esconder). */
function rawCommandChecks(cmd: string): Verdict | null {
  const checks: [RegExp, string][] = [
    [/--no-verify\b/i, 'Saltarse los hooks de git (--no-verify) está prohibido.'],
    [/\b(pnpm|npm|yarn)\s+(run\s+)?(unlock|totp|rules:\w+)\b|\bomni(\.cmd)?\s+(unlock|totp|init|brief)\b|cli[\\/](unlock|totp|init|brief)\b/i, 'El candado, el código TOTP y las reglas solo los maneja el dueño en la laptop.'],
    [/core\.hooksPath/i, 'Cambiar core.hooksPath desactiva los hooks de seguridad: prohibido.'],
    [/\bALLOW_PROD\b|\bPROD_DB_URL\b|supabase-prod/i, 'Acceso de escritura a producción: prohibido.'],
    [/--dangerously-skip-permissions|--permission-mode\s+bypassPermissions/i, 'Saltarse los permisos de Claude Code: prohibido.'],
    [/(powershell|pwsh)(\.exe)?\b.*\s-(e|ec|enc|encodedcommand)\s+[A-Za-z0-9+/=]{16,}/i, 'Comando PowerShell codificado (no inspeccionable): prohibido.'],
    [/\$\{?[A-Z_]*(TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|PRIVATE_?KEY)[A-Z_]*\}?/, 'Expandir variables con secretos está prohibido.'],
    [/\$env:[A-Za-z_]*(TOKEN|SECRET|PASSWORD|KEY)/i, 'Leer variables de entorno con secretos está prohibido.'],
    [/\b(gci|dir|ls|get-childitem)\s+env:/i, 'Listar variables de entorno está prohibido (pueden tener secretos).'],
  ];
  for (const [re, reason] of checks) if (re.test(cmd)) return v('forbidden', reason);
  return null;
}

const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'pwsh', 'powershell', 'cmd', 'git-bash']);

function classifyCommand(command: string, kind: ShellKind, ctx: PolicyContext, depth: number): Verdict {
  if (depth > 3) return v('sensitive', 'Comando anidado demasiado profundo para analizarlo.');
  const raw = rawCommandChecks(command);
  if (raw) return raw;

  const parsed = parseCommand(command, kind);
  let result: Verdict = v('read', 'comando de solo lectura');
  if (parsed.dynamic) result = worst(result, v('runCode', 'contiene sustitución de comandos'));

  const state = { cwd: ctx.projectRoot, branch: ctx.currentBranch };
  for (const seg of parsed.segments) {
    const segVerdict = classifySegment(seg, kind, ctx, state, depth);
    result = worst(result, segVerdict);
    if (result.cls === 'forbidden') return result;
  }
  return result;
}

interface ShellState {
  cwd: string;
  branch: string | null;
}

/** Comandos de solo lectura (sin efectos) — se revisan sus rutas. */
const READ_CMDS = new Set([
  'cat', 'type', 'gc', 'get-content', 'head', 'tail', 'less', 'more', 'ls', 'dir', 'gci', 'get-childitem',
  'pwd', 'get-location', 'echo', 'write-output', 'write-host', 'printf', 'grep', 'egrep', 'rg', 'findstr',
  'select-string', 'sls', 'wc', 'sort', 'uniq', 'diff', 'fc', 'tree', 'which', 'where', 'get-command', 'gcm',
  'test-path', 'resolve-path', 'get-date', 'date', 'stat', 'file', 'measure-object', 'select-object', 'select',
  'where-object', 'foreach-object', 'sort-object', 'format-table', 'format-list', 'ft', 'fl', 'out-string',
  'get-item', 'gi', 'get-itemproperty', 'split-path', 'join-path', 'basename', 'dirname', 'realpath', 'true',
  'false', 'test', '[', 'sleep', 'start-sleep', 'jq', 'cut', 'tr', 'awk', 'column', 'nl', 'xxd', 'od',
  'whoami', 'hostname', 'uname', 'ver', 'get-filehash', 'certutil', 'convertfrom-json', 'convertto-json',
  'compare-object', 'get-process', 'ps', 'tasklist', 'exit', 'clear', 'cls', 'set-location', 'sl', 'chdir', 'cd',
  'push-location', 'pop-location', 'pushd', 'popd', 'out-null', 'local', 'read',
]);
const DELETE_CMDS = new Set(['rm', 'del', 'erase', 'rmdir', 'rd', 'remove-item', 'ri', 'unlink', 'shred']);
const WRITE_CMDS = new Set([
  'mkdir', 'md', 'new-item', 'ni', 'touch', 'cp', 'copy', 'copy-item', 'cpi', 'mv', 'move', 'move-item', 'mi',
  'rename-item', 'ren', 'rni', 'set-content', 'add-content', 'ac', 'out-file', 'tee', 'tee-object',
  'ln', 'new-symlink', 'chmod', 'expand-archive', 'compress-archive', 'tar', 'unzip', 'zip', 'patch',
]);
const VERIFY_TOOLS = new Set(['tsc', 'vitest', 'eslint', 'prettier', 'jest', 'biome', 'playwright']);
const RUN_CODE = new Set(['node', 'tsx', 'ts-node', 'python', 'python3', 'py', 'deno', 'bun', 'ruby', 'perl', 'php', 'java', 'go', 'cargo', 'dotnet', 'make']);
const NET_CMDS = new Set(['curl', 'wget', 'invoke-webrequest', 'iwr', 'invoke-restmethod', 'irm', 'http', 'https', 'xh']);
const SYSTEM_CMDS = new Set([
  'reg', 'regedit', 'sc', 'set-itemproperty', 'sp', 'new-itemproperty', 'remove-itemproperty', 'set-service',
  'stop-service', 'start-service', 'restart-service', 'stop-process', 'spps', 'kill', 'taskkill', 'pkill', 'killall',
  'shutdown', 'restart-computer', 'stop-computer', 'bcdedit', 'netsh', 'set-executionpolicy', 'powercfg',
  'schtasks', 'register-scheduledtask', 'unregister-scheduledtask', 'net', 'icacls', 'takeown', 'setx',
  'winget', 'choco', 'scoop', 'msiexec', 'install-module', 'install-package', 'uninstall-module',
  'add-mppreference', 'set-mppreference', 'sudo', 'runas', 'start-process', 'saps', 'start', 'invoke-command',
  'icm', 'new-service', 'set-acl', 'mount', 'subst', 'attrib', 'wsl', 'docker', 'ssh', 'scp', 'sftp', 'rsync',
  'npm-login', 'su', 'crontab', 'systemctl', 'launchctl',
]);
const FORBIDDEN_CMDS = new Set(['format', 'diskpart', 'mkfs', 'dd', 'cipher', 'vssadmin', 'wmic', 'claude', 'printenv']);
const DYNAMIC_CMDS = new Set(['eval', 'iex', 'invoke-expression', 'source', '.', '&', 'exec', 'xargs', 'call']);
const PKG_MANAGERS = new Set(['pnpm', 'npm', 'yarn', 'bun', 'npx', 'pnpx', 'bunx']);

function classifySegment(seg: Segment, kind: ShellKind, ctx: PolicyContext, state: ShellState, depth: number): Verdict {
  const [arg0, ...args] = seg.argv;
  let result: Verdict = v('read', 'sin efectos');

  // Redirecciones a archivo = escritura.
  for (const target of seg.redirects) {
    result = worst(result, classifyWritePath(target, state.cwd, ctx, state.branch));
  }
  if (arg0 === undefined) return result;

  // Variables de entorno delante del comando: FOO=bar cmd
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(arg0)) {
    return worst(result, classifySegment({ argv: args, redirects: [] }, kind, ctx, state, depth));
  }

  const name = commandName(arg0);

  // Cualquier argumento que sea un archivo de secretos → prohibido (cat .env, cp .env x...).
  for (const a of seg.argv) {
    if (isSensitivePath(a) || (looksLikePath(a) && isSensitivePath(resolvePath(a, state.cwd)))) {
      return v('forbidden', `Acceder a un archivo de secretos (${a}) está prohibido.`);
    }
  }

  // Fuera del proyecto, todo lo que no sea informativo pide permiso sensible.
  const outside = !isInside(state.cwd, ctx.projectRoot);

  if (FORBIDDEN_CMDS.has(name)) return v('forbidden', `Comando prohibido: ${name}`);
  if (['env', 'set', 'export', 'declare'].includes(name) && args.length === 0) {
    return v('forbidden', 'Listar variables de entorno está prohibido (pueden tener secretos).');
  }
  if (name === 'env') {
    const inner = args.filter((a) => !a.includes('=') && !a.startsWith('-'));
    return worst(result, classifySegment({ argv: inner, redirects: [] }, kind, ctx, state, depth));
  }
  if (name === 'set' || name === 'export' || name === 'declare') return result;

  if (name === 'cd' || name === 'set-location' || name === 'sl' || name === 'chdir' || name === 'pushd' || name === 'push-location') {
    const target = args.find((a) => !a.startsWith('-'));
    if (target) state.cwd = resolvePath(target, state.cwd);
    return result;
  }

  if (SHELLS.has(name)) return worst(result, classifyNestedShell(name, args, ctx, depth));
  if (DYNAMIC_CMDS.has(name)) return v('sensitive', `Ejecuta código dinámico no inspeccionable (${name}).`);
  if (SYSTEM_CMDS.has(name)) return v('sensitive', `Cambia el sistema, procesos o servicios (${name}).`);

  if (name === 'git') return worst(result, classifyGit(args, ctx, state, outside));
  if (name === 'gh') return worst(result, classifyGh(args));
  if (PKG_MANAGERS.has(name)) return worst(result, withOutside(classifyPkg(name, args, ctx), outside));
  if (['vercel', 'netlify', 'fly', 'flyctl', 'koyeb', 'railway', 'heroku', 'firebase', 'supabase', 'wrangler', 'aws', 'az', 'gcloud'].includes(name)) {
    return worst(result, classifyCloud(name, args));
  }

  if (DELETE_CMDS.has(name)) return worst(result, classifyDelete(args, ctx, state));
  if (WRITE_CMDS.has(name) || (name === 'sed' && args.some((a) => a === '-i' || a.startsWith('-i')))) {
    const targets = args.filter((a) => !a.startsWith('-') && (looksLikePath(a) || !/[*?]/.test(a)));
    let r: Verdict = v('localWrite', `escritura de archivos (${name})`);
    for (const t of targets) r = worst(r, classifyWritePath(t, state.cwd, ctx, state.branch));
    return worst(result, r);
  }
  if (name === 'find' && args.some((a) => a === '-delete' || a === '-exec' || a === '-execdir')) {
    return v('sensitive', 'find con -delete/-exec (borrado o ejecución en masa).');
  }

  if (NET_CMDS.has(name)) return worst(result, classifyNet(args));
  if (VERIFY_TOOLS.has(name)) return worst(result, withOutside(v('verify', `verificación (${name})`), outside));
  if (RUN_CODE.has(name)) {
    if (args.length === 1 && /^(-v|--version|-V)$/.test(args[0] ?? '')) return result;
    if (args.some((a) => /^(-e|-c|-p|-pe|--eval|--print|eval|-r|-)$/.test(a))) {
      return worst(result, withOutside(v('unknown', `código en línea que no se puede analizar (${name})`), outside));
    }
    return worst(result, withOutside(v('runCode', `ejecuta código (${name} ${args.slice(0, 2).join(' ')})`), outside));
  }

  if (READ_CMDS.has(name)) {
    for (const a of args) {
      if (looksLikePath(a) && !isOwn(resolvePath(a, state.cwd), ctx)) {
        return v('sensitive', `Lee fuera del proyecto: ${a}`);
      }
    }
    return worst(result, outside && !['pwd', 'echo', 'write-output', 'write-host', 'printf', 'get-location', 'sleep', 'start-sleep', 'true', 'false', 'exit'].includes(name)
      ? v('sensitive', `Comando fuera del proyecto (${state.cwd})`)
      : v('read', `lectura (${name})`));
  }

  return worst(result, withOutside(v('unknown', `comando no reconocido: ${name}`), outside));
}

function withOutside(verdict: Verdict, outside: boolean): Verdict {
  if (!outside || verdict.cls === 'forbidden') return verdict;
  return v('sensitive', `Fuera del proyecto: ${verdict.reason}`);
}

function classifyNestedShell(name: string, args: string[], ctx: PolicyContext, depth: number): Verdict {
  const lower = args.map((a) => a.toLowerCase());
  if (lower.some((a) => /^-(e|ec|enc|encodedcommand)$/.test(a))) {
    return v('forbidden', 'PowerShell con comando codificado: prohibido.');
  }
  const flagIdx = lower.findIndex((a) => a === '-c' || a === '-command' || a === '/c' || a === '/k' || a === '-lc');
  if (flagIdx >= 0) {
    const inner = args.slice(flagIdx + 1).join(' ');
    const kind: ShellKind = name === 'pwsh' || name === 'powershell' || name === 'cmd' ? 'powershell' : 'bash';
    return classifyCommand(inner, kind, ctx, depth + 1);
  }
  return v('sensitive', `Abre un shell (${name}) con un script que no se puede revisar.`);
}

function classifyGit(args: string[], ctx: PolicyContext, state: ShellState, outside: boolean): Verdict {
  // Opciones globales: -C <ruta>, -c k=v, --git-dir, --work-tree
  let i = 0;
  let cwd = state.cwd;
  while (i < args.length && (args[i] ?? '').startsWith('-')) {
    const a = args[i] ?? '';
    if (a === '-C') {
      cwd = resolvePath(args[i + 1] ?? '.', cwd);
      i += 2;
    } else if (a === '-c' || a === '--git-dir' || a === '--work-tree' || a === '--namespace') {
      i += 2;
    } else {
      i++;
    }
  }
  const isOutside = outside || !isInside(cwd, ctx.projectRoot);
  const sub = args[i] ?? '';
  const rest = args.slice(i + 1);
  const onBase = isProtected(state.branch, ctx);
  const base = onBase ? (state.branch ?? ctx.baseBranch) : ctx.baseBranch;
  const has = (...flags: string[]): boolean => rest.some((r) => flags.includes(r));

  const r = ((): Verdict => {
    switch (sub) {
      case '':
      case 'status': case 'log': case 'diff': case 'show': case 'blame': case 'rev-parse': case 'ls-files':
      case 'describe': case 'shortlog': case 'grep': case 'reflog': case 'ls-remote': case 'cat-file':
      case 'rev-list': case 'name-rev': case 'merge-base': case 'show-ref': case 'whatchanged': case 'help':
      case 'version': case '--version':
        return v('read', `git ${sub || ''} (lectura)`.trim());
      case 'fetch':
        return v('read', 'git fetch (solo descarga)');
      case 'branch': {
        if (has('-d', '-D', '--delete')) return v('sensitive', 'Borrar ramas de git.');
        if (has('-m', '-M', '--move', '-f', '--force', '-c', '-C')) return v('destructive', 'Renombrar o forzar ramas.');
        return rest.filter((x) => !x.startsWith('-')).length > 0 ? v('localWrite', 'crear rama') : v('read', 'listar ramas');
      }
      case 'remote':
        return rest.length === 0 || has('-v', '--verbose') || rest[0] === 'show' || rest[0] === 'get-url'
          ? v('read', 'git remote (lectura)')
          : v('sensitive', 'Cambia los remotos de git.');
      case 'config':
        return has('--get', '--list', '-l', '--get-all', '--show-origin') ? v('read', 'git config (lectura)') : v('sensitive', 'Cambia la configuración de git.');
      case 'add': case 'mv': case 'stash': case 'tag': case 'notes': case 'worktree': case 'pull': case 'apply': case 'am':
        if (sub === 'tag' && has('-d', '--delete')) return v('sensitive', 'Borrar tags.');
        if (sub === 'worktree' && rest[0] === 'remove') return v('destructive', 'Quitar un worktree.');
        return v('localWrite', `git ${sub}`);
      case 'commit':
        return onBase ? v('baseWrite', `Commit directo en la rama base (${base}).`) : v('localWrite', 'git commit en rama de trabajo');
      case 'checkout': case 'switch': {
        if (has('--', '.') || (sub === 'checkout' && has('-f', '--force'))) return v('destructive', 'Descarta cambios locales.');
        const target = rest.filter((x) => !x.startsWith('-')).at(-1);
        if (target && sub === 'checkout' && !has('-b', '-B') && (looksLikePath(target) || /\.[a-z0-9]+$/i.test(target))) {
          return v('destructive', `git checkout de archivos descarta cambios: ${target}`);
        }
        if (target && !has('-b', '-B', '-c', '-C', '--orphan')) state.branch = target;
        if (target && has('-b', '-c')) state.branch = target;
        return v('localWrite', `git ${sub}`);
      }
      case 'restore':
        return has('--staged', '-S') && !has('--worktree', '-W') ? v('localWrite', 'git restore --staged') : v('destructive', 'Descarta cambios locales.');
      case 'reset':
        return has('--hard', '--merge', '--keep') ? v('destructive', 'git reset que descarta cambios.') : v('localWrite', 'git reset');
      case 'clean':
        return v('destructive', 'git clean borra archivos sin versionar.');
      case 'rm':
        return v('destructive', 'git rm borra archivos.');
      case 'merge': case 'rebase': case 'cherry-pick': case 'revert':
        if (onBase) return v('forbidden', `${sub} sobre la rama base (${base}) está prohibido.`);
        if (sub === 'rebase' && has('-i', '--interactive')) return v('unknown', 'rebase interactivo');
        return v('localWrite', `git ${sub} en rama de trabajo`);
      case 'push':
        return classifyPush(rest, ctx, state.branch);
      case 'gc': case 'prune': case 'filter-branch': case 'filter-repo': case 'update-ref': case 'replace':
      case 'submodule': case 'lfs': case 'credential': case 'init': case 'clone':
        return v('sensitive', `git ${sub} (operación delicada)`);
      default:
        return v('unknown', `git ${sub}`);
    }
  })();
  return r.cls === 'read' || r.cls === 'forbidden' ? r : withOutside(r, isOutside);
}

function classifyPush(rest: string[], ctx: PolicyContext, branch: string | null): Verdict {
  const flags = rest.filter((r) => r.startsWith('-'));
  const positional = rest.filter((r) => !r.startsWith('-'));
  if (flags.some((f) => /^(-f|--force|--force-with-lease.*|--force-if-includes|--mirror|--all|--delete|-d|--prune)$/.test(f))) {
    return v('forbidden', `git push con ${flags.join(' ')}: prohibido (force/mirror/all/delete).`);
  }
  const refspecs = positional.slice(1);
  if (refspecs.some((r) => r.startsWith('+') || r.startsWith(':'))) {
    return v('forbidden', 'git push forzado o borrado de rama remota: prohibido.');
  }
  const target = refspecs
    .map((r) => (r.includes(':') ? r.split(':').pop() ?? '' : r))
    .map((dst) => (dst === 'HEAD' || dst === '@' ? branch : dst))
    .find((dst) => isProtected(dst, ctx));
  if (target) return v('forbidden', `Push a una rama protegida (${target}) está prohibido.`);
  if (refspecs.length === 0) {
    if (branch === null) return v('sensitive', 'git push sin rama explícita y no sé en qué rama estás.');
    if (isProtected(branch, ctx)) return v('forbidden', `Push a una rama protegida (${branch}) está prohibido.`);
  }
  return v('pushWork', `git push a rama de trabajo (${refspecs.join(' ') || branch || '?'})`);
}

function classifyGh(args: string[]): Verdict {
  const [group = '', action = ''] = args;
  const key = `${group} ${action}`.trim();
  if (['pr merge', 'repo delete', 'repo archive', 'secret set', 'secret delete', 'auth login', 'auth logout', 'auth token', 'auth refresh', 'release delete', 'variable set', 'variable delete'].includes(key) || group === 'secret' || group === 'auth') {
    return v('forbidden', `gh ${key}: prohibido (merge, secretos, cuentas o borrado).`);
  }
  if (['view', 'list', 'status', 'checks', 'diff', 'watch'].includes(action) || group === 'search' || group === 'browse') {
    return v('read', `gh ${key} (lectura)`);
  }
  if (group === 'api') {
    const writes = args.some((a) => /^(-X|--method)$/i.test(a)) || args.some((a) => /^(-f|-F|--field|--raw-field|--input)$/.test(a));
    return writes ? v('sensitive', 'gh api con escritura.') : v('networkRead', 'gh api (lectura)');
  }
  return v('sensitive', `gh ${key}: escribe en GitHub.`);
}

function classifyPkg(name: string, args: string[], ctx: PolicyContext): Verdict {
  const lower = args.map((a) => a.toLowerCase());
  if (lower.some((a) => a === '-g' || a === '--global' || a === '--location=global') || lower[0] === 'global') {
    return v('sensitive', `Instalación global (${name} ${args.join(' ')}).`);
  }
  const positional: string[] = [];
  for (let i = 0; i < lower.length; i++) {
    const a = lower[i] ?? '';
    if (/^(--filter|-f|-c|--dir|--prefix|--workspace|-w)$/.test(a)) {
      i++;
      continue;
    }
    if (!a.startsWith('-')) positional.push(a);
  }
  const [sub = '', second = ''] = positional;
  if (['publish', 'unpublish', 'deprecate', 'owner', 'access', 'login', 'logout', 'adduser', 'token', 'dist-tag'].includes(sub)) {
    return v('sensitive', `${name} ${sub}: publica o toca cuentas del registro.`);
  }
  if (name === 'npx' || name === 'pnpx' || name === 'bunx' || sub === 'dlx' || sub === 'exec' || sub === 'x') {
    const tool = name === 'npx' || name === 'pnpx' || name === 'bunx' ? sub : second;
    if (VERIFY_TOOLS.has(tool)) return v('verify', `verificación (${tool})`);
    return v('runCode', `ejecuta un paquete (${tool || '?'})`);
  }
  if (['install', 'i', 'add', 'ci', 'update', 'up', 'upgrade', 'remove', 'rm', 'uninstall', 'un', 'link', 'unlink', 'rebuild', 'prune', 'dedupe', 'import', 'patch', 'patch-commit', 'approve-builds'].includes(sub)) {
    return v('deps', `Cambia dependencias (${name} ${sub}).`);
  }
  if (['list', 'ls', 'why', 'outdated', 'view', 'info', 'show', 'licenses', 'config', '--version', '-v', 'help', 'root', 'bin', 'store'].includes(sub) || sub === '') {
    if (sub === 'config' && (second === 'set' || second === 'delete')) return v('sensitive', 'Cambia la configuración del gestor de paquetes.');
    return v('read', `${name} ${sub} (lectura)`);
  }
  if (sub === 'audit') return lower.includes('fix') ? v('deps', 'audit fix cambia dependencias') : v('networkRead', 'audit');
  const script = sub === 'run' || sub === 'run-script' ? second : sub;
  if (/deploy|release|publish|prod/.test(script)) return v('sensitive', `Script "${script}" parece desplegar o publicar.`);
  if (sub === 'test' || sub === 't' || ctx.verifyScripts.includes(script) || VERIFY_TOOLS.has(script)) return v('verify', `verificación (${name} ${script})`);
  return v('runCode', `script del proyecto: ${script}`);
}

function classifyCloud(name: string, args: string[]): Verdict {
  const joined = args.join(' ').toLowerCase();
  if (/(^|\s)--prod(uction)?\b/.test(joined) || /\b(promote|redeploy|rollback)\b/.test(joined) || /^env\s+(add|rm|remove|pull)/.test(joined)) {
    return v('forbidden', `${name} ${args.join(' ')}: deploy o envs de producción, prohibido.`);
  }
  if (['koyeb', 'heroku', 'fly', 'flyctl', 'railway'].includes(name) && /\b(deploy|up|release)\b/.test(joined)) {
    return v('forbidden', `${name}: deploy, prohibido.`);
  }
  if (name === 'supabase' && /\bdb\s+(push|reset)\b|\bmigration\s+(repair|up)\b|--linked/.test(joined)) {
    return v('sensitive', `supabase ${args.join(' ')}: escribe en una base remota.`);
  }
  if (name === 'vercel' && (args.length === 0 || args[0] === 'deploy' || args[0] === '--yes')) {
    return v('pushWork', 'vercel deploy de preview');
  }
  return v('sensitive', `${name} ${args.slice(0, 2).join(' ')}: servicio en la nube.`);
}

function classifyDelete(args: string[], ctx: PolicyContext, state: ShellState): Verdict {
  const lower = args.map((a) => a.toLowerCase());
  const recursive = lower.some((a) => (/^-[a-z]{1,3}$/.test(a) && a.includes('r')) || a === '--recursive' || a === '-recurse' || a === '/s');
  const targets = args.filter((a) => !a.startsWith('-') && !/^\/[a-z]$/i.test(a));
  if (targets.length === 0) return v('destructive', 'borrado');
  for (const t of targets) {
    const abs = resolvePath(t, state.cwd);
    if (!isInside(abs, ctx.projectRoot)) return v('sensitive', `Borra fuera del proyecto: ${abs}`);
    if (abs.toLowerCase() === ctx.projectRoot.toLowerCase() || /^[.\\/]*\*?$/.test(t)) return v('sensitive', 'Borra la raíz del proyecto.');
    if (isProtectionPath(abs)) return v('sensitive', `Borra archivos de protección: ${abs}`);
  }
  if (recursive || targets.some((t) => /[*?]/.test(t))) return v('sensitive', `Borrado en masa: ${targets.join(' ')}`);
  return v('destructive', `Borra ${targets.join(' ')}`);
}

function classifyNet(args: string[]): Verdict {
  const writes = args.some((a) => /^(-X|--request|-Method|-d|--data.*|-F|--form|-T|--upload-file|-Body|--json|-InFile)$/i.test(a));
  const method = args.find((_, i) => /^(-X|--request|-Method)$/i.test(args[i - 1] ?? ''));
  if (writes && !(method && /^(GET|HEAD)$/i.test(method))) return v('sensitive', 'Petición de red que envía o modifica datos.');
  return v('networkRead', 'descarga desde internet');
}
