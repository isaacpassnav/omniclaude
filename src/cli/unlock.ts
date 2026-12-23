/**
 * Quita el candado de pánico. Solo se puede correr en la laptop: `pnpm unlock`.
 */
import { StateStore } from '../state/store.js';

const store = new StateStore(process.env['STATE_DIR'] ?? '.omniclaude');
const lock = store.getLock();
if (!lock) {
  console.log('No hay candado activo.');
} else {
  store.clearLock();
  console.log(`🔓 Candado quitado (era: "${lock.reason}", desde ${lock.at}).`);
  console.log('Revisa el log en .omniclaude/logs antes de volver a arrancar con: pnpm start');
}
