/** Crea `.omniclaude/reglas.json` con preguntas, o migra `projects.json`. Solo en la laptop: `omni init`. */
import { existsSync, mkdirSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MOVED_VARS } from '../config/env.js';
import { ProjectRegistry } from '../projects/registry.js';
import { parseRules, readJson, RULES_FILE } from '../rules/rules.js';
import { askRules, migrateRules, toFileText } from '../rules/setup.js';
import { StateStore } from '../state/store.js';
import { consoleAsk } from './prompt.js';

const { dir } = new StateStore(process.env['STATE_DIR'] ?? '.omniclaude');
const file = join(dir, RULES_FILE);
const legacy = join(dir, 'projects.json');

const findRepos = (root: string): string[] =>
  existsSync(root) ? readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory() && existsSync(join(root, e.name, '.git'))).map((e) => e.name) : [];

async function main(): Promise<number> {
  if (existsSync(file)) {
    console.log(`Ya tienes reglas en ${file}\nEdítalas ahí y usa: omni restart`);
    return 1;
  }
  const { ask, close } = consoleAsk();
  try {
    const migrating = existsSync(legacy);
    if (migrating) console.log('Encontré projects.json: paso tus reglas actuales al archivo único. Solo faltan dos datos.\n');
    const input = migrating ? await migrateRules(ask, readJson(legacy), process.env) : await askRules(ask, findRepos);
    const text = toFileText(input);
    new ProjectRegistry(parseRules(JSON.parse(text))); // rutas y repetidos, antes de guardar
    writeFileSync(file, text, { encoding: 'utf8', flag: 'wx' });
    console.log(`\n✅ Reglas guardadas en ${file}`);
    if (migrating) {
      const backups = join(dir, 'backups');
      mkdirSync(backups, { recursive: true });
      const target = join(backups, `projects-${Date.now()}.json`);
      renameSync(legacy, target);
      console.log(`   Respaldo del formato anterior: ${target}`);
    }
    const moved = MOVED_VARS.filter((k) => process.env[k] !== undefined);
    if (moved.length > 0) console.log(`⚠️  Borra estas líneas de .env, ya están en las reglas: ${moved.join(', ')}`);
    console.log('Revísalas y sigue con: omni brief (genera el brief y el plan) y omni restart');
    return 0;
  } finally {
    close();
  }
}

main().then(
  (codeNumber) => {
    process.exitCode = codeNumber;
  },
  (err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  },
);
