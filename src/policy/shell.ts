/**
 * Tokenizador conservador de comandos Bash/PowerShell para el motor de políticas.
 * No ejecuta nada: separa el comando en "segmentos" (comandos simples) con sus argumentos
 * y destinos de redirección. Ante la duda separa de más: es preferible preguntar de más.
 */

export type ShellKind = 'bash' | 'powershell';

/** Un comando simple dentro de una línea compuesta. */
export interface Segment {
  argv: string[];
  /** Archivos destino de redirecciones (`> f`, `>> f`, `2> f`). */
  redirects: string[];
}

export interface ParsedCommand {
  segments: Segment[];
  /** Hay sustitución de comandos o construcciones que no se pueden analizar del todo. */
  dynamic: boolean;
}

const BASH_SPECIAL_AFTER_BACKSLASH = new Set([' ', '"', "'", '\\', '$', '`', '\n', '&', '|', ';', '(', ')', '<', '>', '{', '}']);

/**
 * Parsea un comando en segmentos. Separadores: `&&`, `||`, `;`, `|`, `&`, saltos de línea,
 * `$(`, `(`, `)`, `{`, `}` y (en bash) backticks. Las comillas agrupan argumentos.
 */
export function parseCommand(command: string, kind: ShellKind): ParsedCommand {
  const segments: Segment[] = [];
  let argv: string[] = [];
  let redirects: string[] = [];
  let token = '';
  let hasToken = false;
  let expectRedirect = false;
  let dynamic = false;

  const pushToken = (): void => {
    if (!hasToken) return;
    if (expectRedirect) {
      redirects.push(token);
      expectRedirect = false;
    } else {
      argv.push(token);
    }
    token = '';
    hasToken = false;
  };
  const pushSegment = (): void => {
    pushToken();
    if (argv.length > 0 || redirects.length > 0) segments.push({ argv, redirects });
    argv = [];
    redirects = [];
    expectRedirect = false;
  };

  const s = command;
  for (let i = 0; i < s.length; i++) {
    const c = s[i] ?? '';
    const next = s[i + 1] ?? '';

    // Escapes
    if (kind === 'bash' && c === '\\') {
      if (BASH_SPECIAL_AFTER_BACKSLASH.has(next)) {
        if (next !== '\n') {
          token += next;
          hasToken = true;
        }
        i++;
      } else {
        token += c; // rutas de Windows: D:\workDev
        hasToken = true;
      }
      continue;
    }
    if (kind === 'powershell' && c === '`') {
      if (next && next !== '\n' && next !== '\r') {
        token += next;
        hasToken = true;
      }
      i++;
      continue;
    }

    // Comillas
    if (c === "'") {
      const end = s.indexOf("'", i + 1);
      const stop = end === -1 ? s.length : end;
      token += s.slice(i + 1, stop);
      hasToken = true;
      i = stop;
      continue;
    }
    if (c === '"') {
      let j = i + 1;
      let buf = '';
      while (j < s.length && s[j] !== '"') {
        if (s[j] === '\\' && kind === 'bash' && (s[j + 1] === '"' || s[j + 1] === '\\' || s[j + 1] === '$' || s[j + 1] === '`')) {
          buf += s[j + 1] ?? '';
          j += 2;
          continue;
        }
        if (s[j] === '`' && kind === 'powershell') {
          buf += s[j + 1] ?? '';
          j += 2;
          continue;
        }
        if (s[j] === '$' && s[j + 1] === '(') dynamic = true;
        if (s[j] === '`' && kind === 'bash') dynamic = true;
        buf += s[j] ?? '';
        j++;
      }
      token += buf;
      hasToken = true;
      i = j;
      continue;
    }

    // Sustitución de comandos: el contenido se analiza como segmentos propios.
    if (c === '$' && next === '(') {
      dynamic = true;
      pushSegment();
      i++;
      continue;
    }
    if (kind === 'bash' && c === '`') {
      dynamic = true;
      pushSegment();
      continue;
    }
    if (c === '$' && next === '{') {
      // ${VAR} en bash: parte del token.
      const end = s.indexOf('}', i);
      const stop = end === -1 ? s.length - 1 : end;
      token += s.slice(i, stop + 1);
      hasToken = true;
      i = stop;
      continue;
    }

    // Redirecciones
    if (c === '>' || (c === '<' && kind === 'bash')) {
      pushToken();
      if (next === '>') i++;
      if (next === '&' || s[i + 1] === '&') {
        // 2>&1 / >&2: no es archivo
        i++;
        while (/[0-9]/.test(s[i + 1] ?? '')) i++;
        continue;
      }
      expectRedirect = c === '>';
      continue;
    }
    if (/[0-9]/.test(c) && next === '>' && !hasToken) {
      continue; // el "2" de 2>
    }

    // Separadores
    if (c === '&' || c === '|' || c === ';' || c === '\n' || c === '\r' || c === '(' || c === ')' || c === '{' || c === '}') {
      if ((c === '&' && next === '&') || (c === '|' && next === '|')) i++;
      pushSegment();
      continue;
    }

    if (c === ' ' || c === '\t') {
      pushToken();
      continue;
    }

    token += c;
    hasToken = true;
  }
  pushSegment();
  return { segments, dynamic };
}

/** Nombre normalizado del ejecutable: sin ruta, sin .exe/.cmd, en minúsculas. */
export function commandName(arg0: string): string {
  const base = arg0.replace(/^.*[\\/]/, '').toLowerCase();
  return base.replace(/\.(exe|cmd|bat|ps1)$/, '');
}
