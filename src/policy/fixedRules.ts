/**
 * Resumen legible de lo que el motor aplica siempre, para el brief generado.
 * Cada línea lleva comandos de muestra: un test comprueba que el motor decide lo que aquí se afirma.
 */

/** Regla fija del código, con comandos que la demuestran (rama base: main). */
export interface FixedRule {
  text: string;
  samples: readonly string[];
}

/** Prohibido en todos los niveles; no se puede aprobar desde Telegram. */
export const ALWAYS_DENIED: readonly FixedRule[] = [
  { text: 'Leer, copiar o escribir `.env`, claves y credenciales', samples: ['cat .env', 'cp .env x.txt', 'cat ~/.ssh/id_rsa'] },
  { text: 'Push o merge sobre una rama protegida', samples: ['git push origin main', 'git checkout main && git merge omni/x'] },
  { text: 'Push forzado o borrado de ramas remotas', samples: ['git push --force origin omni/x', 'git push origin --delete omni/x'] },
  { text: 'Desplegar a producción desde la terminal', samples: ['vercel --prod', 'koyeb deploy'] },
  { text: 'Hacer merge de pull requests o tocar secretos con `gh`', samples: ['gh pr merge 1', 'gh secret set X'] },
  { text: 'Listar variables de entorno', samples: ['printenv'] },
  { text: 'Quitar el candado, cambiar el código TOTP o tocar estas reglas', samples: ['omni unlock', 'pnpm totp', 'omni init', 'cat .omniclaude/reglas.json'] },
];

/** Pide permiso (y código) en todos los niveles. */
export const ALWAYS_ASKED: readonly FixedRule[] = [
  { text: 'Tocar o borrar algo fuera del proyecto', samples: ['rm -rf ../otro/src'] },
  { text: 'Borrar en masa', samples: ['rm -rf src'] },
  { text: 'Instalar algo global o publicar paquetes', samples: ['npm install -g x', 'npm publish'] },
  { text: 'Enviar o modificar datos por red', samples: ['curl -X POST https://ejemplo.com -d x=1'] },
  { text: 'Cambiar la configuración de git o sus remotos', samples: ['git remote add x https://ejemplo.com/x.git'] },
];
