/**
 * Punto de entrada de omniclaude. Uso: `pnpm start` (lee .env).
 */
import { join } from 'node:path';
import { ConfigError, loadConfig } from './config/env.js';
import { StateStore, StateError } from './state/store.js';
import { AuditLog } from './audit/audit.js';
import { Redactor } from './security/redact.js';
import { ProjectRegistry } from './projects/registry.js';
import { KeepAwake } from './system/keepAwake.js';
import { OmniBot } from './telegram/app.js';

async function main(): Promise<number> {
  const config = loadConfig();
  const store = new StateStore(config.STATE_DIR);

  const lock = store.getLock();
  if (lock) {
    console.error(`🔒 omniclaude está bloqueado desde ${lock.at} (${lock.reason}).\n   Si fuiste tú y ya revisaste, desbloquea con: pnpm unlock`);
    return 2;
  }
  const registry = ProjectRegistry.load(join(store.dir, 'projects.json'), {
    root: config.WORKDEV_ROOT,
    baseBranch: config.BASE_BRANCH,
    verifyScripts: config.VERIFY_SCRIPTS,
    checks: config.ABSOLUTE_CHECKS,
  });
  const release = store.acquireInstance();

  const redactor = new Redactor();
  redactor.addKnownValues([config.TELEGRAM_TOKEN]);
  redactor.addFromEnvMap(process.env);
  const audit = new AuditLog(join(store.dir, 'logs'), redactor);

  if (process.env['ANTHROPIC_API_KEY']) {
    console.warn('⚠️  ANTHROPIC_API_KEY está definida en tu entorno: omniclaude la quita para usar tu suscripción.');
  }

  const totp = store.getTotp();
  if (totp) redactor.addKnownValues([totp.secret]);
  const awake = new KeepAwake((state) => {
    audit.write('session', { event: 'power', state });
    console.log(`Energía: ${state}`);
  });

  let exitCode = 0;
  const bot = new OmniBot({
    config,
    store,
    audit,
    redactor,
    awake,
    registry,
    onShutdown: (code) => {
      exitCode = code;
    },
  });

  const shutdown = (signal: string): void => {
    console.log(`\nRecibí ${signal}: apagando…`);
    void bot.stop(signal);
  };
  process.once('SIGINT', () => {
    shutdown('SIGINT');
  });
  process.once('SIGTERM', () => {
    shutdown('SIGTERM');
  });

  audit.write('session', { event: 'bot_start', pid: process.pid });
  awake.start();
  try {
    await bot.start();
  } finally {
    awake.stop();
    audit.write('session', { event: 'bot_stop', exitCode });
    release();
  }
  return exitCode;
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    if (err instanceof StateError) {
      console.error(err.message);
      process.exit(3); // ya hay otra instancia: el lanzador no reintenta
    }
    if (err instanceof ConfigError) console.error(err.message);
    else console.error('Error fatal:', err);
    process.exit(1);
  },
);
