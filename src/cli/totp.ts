/**
 * Configura el código TOTP. Solo se corre en la laptop: `pnpm totp`.
 * Muestra la clave una vez y la guarda cuando un código de la app la confirma.
 */
import { createInterface } from 'node:readline/promises';
import { StateStore } from '../state/store.js';
import { newTotpSecret, verifyTotp } from '../security/totp.js';

const store = new StateStore(process.env['STATE_DIR'] ?? '.omniclaude');
const rl = createInterface({ input: process.stdin, output: process.stdout });
let ok = false;
try {
  const replace = store.getTotp() === null || (await rl.question('Ya hay un código configurado. ¿Reemplazarlo? (si/no) ')).trim().toLowerCase() === 'si';
  if (replace) {
    const secret = newTotpSecret();
    console.log('\nEn tu app autenticadora: agregar cuenta → ingresar clave → tipo "basada en tiempo".');
    console.log(`  Cuenta: omniclaude\n  Clave:  ${secret.replace(/(.{4})/g, '$1 ').trim()}\n`);
    for (let i = 0; i < 3 && !ok; i++) {
      const counter = verifyTotp(secret, (await rl.question('Código de 6 dígitos que muestra la app: ')).trim(), 0);
      if (counter === null) {
        console.log('No coincide. Revisa la clave y la hora del celular.');
        continue;
      }
      store.setTotp(secret, counter);
      ok = true;
    }
    console.log(ok ? '✅ Guardado. Reinicia el bot si estaba corriendo.' : 'No se guardó nada.');
  } else {
    ok = true;
    console.log('Sin cambios.');
  }
} finally {
  rl.close();
}
process.exitCode = ok ? 0 : 1;
