/** Genera BRIEF.md y PLAN.md desde las reglas: `omni brief [carpeta]`. Por defecto en `.omniclaude/` (privado). */
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { renderBrief, renderPlan } from '../rules/brief.js';
import { loadRules, RULES_FILE } from '../rules/rules.js';
import { StateStore } from '../state/store.js';
import { consoleAsk } from './prompt.js';

async function main(): Promise<void> {
  const { dir } = new StateStore(process.env['STATE_DIR'] ?? '.omniclaude');
  const rules = loadRules(join(dir, RULES_FILE));
  const custom = process.argv[2];
  const out = custom ? resolve(custom) : dir;
  if (!existsSync(out) || !statSync(out).isDirectory()) throw new Error(`No existe la carpeta ${out}`);
  if (custom) console.log('⚠️  Llevan nombres y rutas de tus proyectos: no los subas a un repo público.');
  const { ask, close } = consoleAsk();
  try {
    for (const [name, text] of [['BRIEF.md', renderBrief(rules)], ['PLAN.md', renderPlan(rules)]] as const) {
      const file = join(out, name);
      if (existsSync(file)) {
        if (readFileSync(file, 'utf8') === text) {
          console.log(`= Sin cambios: ${file}`);
          continue;
        }
        if ((await ask(`${file} ya existe y es distinto. ¿Reemplazarlo? (si/no) `)).toLowerCase() !== 'si') {
          console.log(`- No lo toqué: ${file}`);
          continue;
        }
      }
      writeFileSync(file, text, 'utf8');
      console.log(`✅ ${file}`);
    }
  } finally {
    close();
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
