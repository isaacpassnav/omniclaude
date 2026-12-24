import { createInterface } from 'node:readline';
import type { Ask } from '../rules/setup.js';

/** Preguntas por consola. Lee línea a línea, así también funciona con la entrada redirigida. */
export function consoleAsk(): { ask: Ask; close: () => void } {
  const rl = createInterface({ input: process.stdin });
  const lines = rl[Symbol.asyncIterator]();
  return {
    ask: async (question) => {
      process.stdout.write(question);
      const next = await lines.next();
      if (next.done) throw new Error('Cancelado: no se guardó nada.');
      return next.value.trim();
    },
    close: () => {
      rl.close();
    },
  };
}
