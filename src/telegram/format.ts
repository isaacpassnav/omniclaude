/**
 * Límite útil por mensaje. Telegram admite 4096 unidades UTF-16 (`string.length`);
 * dejamos margen para cerrar y reabrir bloques de código.
 */
export const TG_LIMIT = 4000;

const segmenter = new Intl.Segmenter('es', { granularity: 'grapheme' });

/** Divide un texto en grafemas (un emoji compuesto cuenta como uno). */
function graphemes(text: string): string[] {
  return Array.from(segmenter.segment(text), (s) => s.segment);
}

/** Corta una línea en trozos de como máximo `max` unidades UTF-16 sin romper grafemas. */
function chunkLine(line: string, max: number): string[] {
  if (line.length <= max) return [line];
  const out: string[] = [];
  let piece = '';
  for (const g of graphemes(line)) {
    if (piece.length + g.length > max) {
      out.push(piece);
      piece = '';
    }
    piece += g;
  }
  if (piece) out.push(piece);
  return out;
}

/**
 * Parte un texto en mensajes de como máximo `limit` unidades UTF-16. Corta por líneas; si el
 * corte cae dentro de un bloque ``` lo cierra y lo reabre en el siguiente mensaje (con el mismo
 * lenguaje). Las líneas más largas que el límite se cortan sin romper emojis.
 */
export function splitMessage(text: string, limit = TG_LIMIT): string[] {
  const reserve = 20; // cierre "\n```" + reapertura "```lenguaje\n"
  const max = limit - reserve;
  const out: string[] = [];
  let current = '';
  let fence: string | null = null; // apertura del bloque abierto, p. ej. "```ts"

  const flush = (): void => {
    out.push(fence ? `${current}\n\`\`\`` : current);
    current = fence ?? '';
  };

  for (const line of text.split('\n')) {
    for (const piece of chunkLine(line, max)) {
      const candidate = current ? `${current}\n${piece}` : piece;
      if (candidate.length > max && current && current !== fence) {
        flush();
        current = current ? `${current}\n${piece}` : piece;
      } else {
        current = candidate;
      }
    }
    const trimmed = line.trimStart();
    if (trimmed.startsWith('```')) fence = fence ? null : trimmed.slice(0, 12);
  }
  if (current && current !== fence) out.push(current);
  return out.filter((m) => m.trim().length > 0);
}

/**
 * Detecta opciones numeradas al final de un mensaje ("1. A", "2) B"...).
 * Devuelve las etiquetas si hay entre 2 y 8 consecutivas empezando en 1; si no, [].
 */
export function detectNumberedOptions(text: string): string[] {
  const lines = text.trimEnd().split('\n');
  const options: string[] = [];
  let expected: number | null = null;
  // Recorre desde el final hacia atrás hasta la primera línea que no sea opción ni vacía.
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i] ?? '';
    if (!line.trim()) {
      if (options.length > 0) break;
      continue;
    }
    const m = /^\s*(?:\*\*)?(\d{1,2})[.)](?:\*\*)?\s+(.+)$/.exec(line);
    if (!m) {
      if (options.length > 0 && /^\s{2,}\S/.test(line)) continue; // detalle indentado de una opción
      break;
    }
    const n = Number(m[1]);
    if (expected !== null && n !== expected) break;
    options.unshift((m[2] ?? '').replace(/\*\*/g, '').trim());
    expected = n - 1;
  }
  if (expected !== 0 || options.length < 2 || options.length > 8) return [];
  return options;
}

/** Recorta un texto a `max` grafemas con "…". */
export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  const g = graphemes(text);
  return g.length <= max ? text : `${g.slice(0, max - 1).join('')}…`;
}
