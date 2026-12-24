/** Bot completo contra un Telegram falso y una sesión de Claude falsa. */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditLog } from '../src/audit/audit.js';
import { claudeMemoryDir, type PermissionAnswer, type SessionHooks, type SessionLike, type SessionOptions } from '../src/claude/session.js';
import { buildConfig, loadEnv } from '../src/config/env.js';
import { ProjectRegistry } from '../src/projects/registry.js';
import { parseRules } from '../src/rules/rules.js';
import { Redactor } from '../src/security/redact.js';
import { newTotpSecret, totpCode } from '../src/security/totp.js';
import { StateStore, type SavedSession } from '../src/state/store.js';
import { KeepAwake } from '../src/system/keepAwake.js';
import { OmniBot, RESTART_CODE } from '../src/telegram/app.js';

const OWNER = 42;
const TOTP_SECRET = newTotpSecret();

interface Sent {
  text: string;
  buttons: { text: string; callback_data: string }[];
}

/** Servidor mínimo de la Bot API. */
class FakeTelegram {
  readonly sent: Sent[] = [];
  pendingAtBoot = 0;
  /** Simula la red caída. */
  offline = false;
  private updates: Record<string, unknown>[] = [];
  private nextId = 1;
  private readonly server: Server;

  constructor() {
    this.server = createServer((req, res) => {
      let body = '';
      req.on('data', (d: Buffer) => (body += d.toString('utf8')));
      req.on('end', () => {
        if (this.offline) {
          req.socket.destroy();
          return;
        }
        const method = (req.url ?? '').split('/').at(-1) ?? '';
        const payload = (body ? JSON.parse(body) : {}) as Record<string, unknown>;
        const result = this.answer(method, payload);
        const reply = (): void => {
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ ok: true, result }));
        };
        if (method === 'getUpdates' && (result as unknown[]).length === 0) setTimeout(reply, 20);
        else reply();
      });
    });
  }

  private answer(method: string, p: Record<string, unknown>): unknown {
    switch (method) {
      case 'getMe':
        return { id: 1, is_bot: true, first_name: 'omni', username: 'omni_bot' };
      case 'getWebhookInfo':
        return { url: '', has_custom_certificate: false, pending_update_count: this.pendingAtBoot };
      case 'getUpdates': {
        const offset = typeof p['offset'] === 'number' ? p['offset'] : 0;
        this.updates = this.updates.filter((u) => (u['update_id'] as number) >= offset);
        return this.updates;
      }
      case 'sendMessage': {
        const markup = p['reply_markup'] as { inline_keyboard?: Sent['buttons'][] } | undefined;
        this.sent.push({ text: String(p['text']), buttons: (markup?.inline_keyboard ?? []).flat() });
        return { message_id: this.sent.length, date: 0, chat: { id: OWNER, type: 'private' }, text: p['text'] };
      }
      default:
        return true;
    }
  }

  async listen(): Promise<string> {
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }
  close(): void {
    this.server.closeAllConnections();
    this.server.close();
  }

  say(text: string, chat = OWNER): void {
    const entities = text.startsWith('/') ? [{ type: 'bot_command', offset: 0, length: text.split(' ')[0]?.length ?? 0 }] : undefined;
    const id = this.nextId++;
    this.updates.push({
      update_id: id,
      message: { message_id: 1000 + id, date: 0, chat: { id: chat, type: 'private', first_name: 'x' }, from: { id: chat, is_bot: false, first_name: 'x' }, text, entities },
    });
  }
  click(label: string): void {
    const b = this.sent.flatMap((s) => s.buttons).findLast((x) => x.text.includes(label));
    if (!b) throw new Error(`No hay botón "${label}"`);
    this.updates.push({
      update_id: this.nextId++,
      callback_query: {
        id: 'cb', chat_instance: 'x', from: { id: OWNER, is_bot: false, first_name: 'x' }, data: b.callback_data,
        message: { message_id: 1, date: 0, chat: { id: OWNER, type: 'private', first_name: 'x' }, text: 'x' },
      },
    });
  }
  async waitFor(re: RegExp, count = 1): Promise<string> {
    return vi.waitFor(
      () => {
        const hits = this.sent.filter((s) => re.test(s.text));
        const hit = hits[count - 1];
        if (!hit) throw new Error(`Falta ${String(re)}. Llegó:\n${this.sent.map((s) => s.text).join('\n---\n')}`);
        return hit.text;
      },
      { timeout: 15_000, interval: 25 },
    );
  }
}

class FakeSession implements SessionLike {
  busy = false;
  costUsd = 0;
  runningAgents = 0;
  isClosed = false;
  readonly startedAt = new Date();
  lastActivity = new Date();
  readonly messages: string[] = [];
  sessionId: string | null;
  model: string | undefined;
  currentLevel;
  constructor(readonly opts: SessionOptions, readonly hooks: SessionHooks) {
    this.sessionId = opts.resumeId ?? null;
    this.model = opts.model;
    this.currentLevel = opts.level;
  }
  get projectRoot(): string {
    return this.opts.projectRoot;
  }
  refreshCost(): Promise<number> {
    return Promise.resolve(this.costUsd);
  }
  setLevel(level: SessionOptions['level']): void {
    this.currentLevel = level;
  }
  start(): void {
    this.isClosed = false;
  }
  send(text: string): void {
    this.messages.push(text);
    this.busy = true;
    this.sessionId ??= 'sesion-1';
  }
  interrupts = 0;
  interrupt(): Promise<void> {
    this.interrupts++;
    this.busy = false;
    return Promise.resolve();
  }
  setModel(model: string): Promise<void> {
    this.model = model;
    return Promise.resolve();
  }
  async close(reason: string): Promise<void> {
    if (this.isClosed) return;
    this.isClosed = true;
    this.busy = false;
    await this.hooks.onClosed(reason);
  }
}

let root = '';
let tg: FakeTelegram;
let apiRoot = '';
let store: StateStore;
let sessions: FakeSession[] = [];
let running: { bot: OmniBot; done: Promise<void>; exit: number | null }[] = [];

const git = (dir: string, ...args: string[]): string => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
function makeRepo(name: string): string {
  const dir = join(root, name);
  mkdirSync(dir);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'test');
  git(dir, 'config', 'user.email', 'test@localhost');
  writeFileSync(join(dir, 'a.txt'), 'uno');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'inicio');
  return dir;
}
/** Espera holgada: con la laptop cargada, git tarda más de 1 s. */
const until = (check: () => void): Promise<void> => vi.waitFor(check, { timeout: 15_000, interval: 25 });
const last = (): FakeSession => {
  const s = sessions.at(-1);
  if (!s) throw new Error('No hay sesión');
  return s;
};
const registered = (): object[] => ['uno', 'dos'].map((name) => ({ name, path: join(root, name), openWithoutCode: true }));
function boot(projects: object[] = registered(), night = 'off'): { exit: number | null; bot: OmniBot; done: Promise<void> } {
  const rules = parseRules({
    version: 1, business: { name: 'Prueba', description: 'x' }, root, extraRoots: [join(root, '.escritorio')], baseBranch: 'main',
    guidelines: ['No usar datos reales.'], verifyScripts: ['test'], checks: ['test'], nightLock: night, projects,
  });
  const config = buildConfig(loadEnv({ TELEGRAM_TOKEN: `123456:${'a'.repeat(35)}` }), rules);
  const redactor = new Redactor();
  const run: { exit: number | null; bot: OmniBot; done: Promise<void> } = {
    exit: null,
    done: Promise.resolve(),
    bot: new OmniBot({
      config, store, redactor, apiRoot,
      audit: new AuditLog(join(store.dir, 'logs'), redactor),
      awake: new KeepAwake(() => undefined),
      registry: new ProjectRegistry(rules),
      onShutdown: (code) => {
        run.exit = code;
      },
      createSession: (o, h) => {
        const s = new FakeSession(o, h);
        sessions.push(s);
        return s;
      },
    }),
  };
  run.done = run.bot.start();
  running.push(run);
  return run;
}
const saved = (over: Partial<SavedSession>): SavedSession => ({
  project: join(root, 'uno'), dir: join(root, 'uno'), sessionId: 'abc-123', level: 'intermedio', model: null, paused: false, busy: false, pending: [], limitUntil: null, ...over,
});

beforeEach(async () => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omni-bot-')));
  store = new StateStore(join(root, '.estado'));
  store.setOwner(OWNER);
  sessions = [];
  running = [];
  tg = new FakeTelegram();
  apiRoot = await tg.listen();
  makeRepo('uno');
  makeRepo('dos');
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(async () => {
  tg.offline = false;
  for (const r of running) {
    await r.bot.stop('fin');
    await r.done;
  }
  tg.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('proyectos y sesión única', () => {
  it('rechaza un segundo /nueva mientras Claude trabaja y lo acepta al terminar', async () => {
    boot();
    await tg.waitFor(/encendido/);
    tg.say('/nueva uno arregla el login');
    await tg.waitFor(/Conectado a .*uno/);
    await until(() => { expect(last().messages).toEqual(['arregla el login']); });

    tg.say('/nueva uno otra cosa');
    tg.say('/nueva dos otra cosa');
    await tg.waitFor(/está trabajando en uno/, 2);
    expect(sessions).toHaveLength(1);

    last().busy = false;
    tg.say('/nueva dos otra cosa');
    await tg.waitFor(/Conectado a .*dos/);
    await until(() => { expect(last().messages).toEqual(['otra cosa']); });
    expect(sessions[0]?.isClosed).toBe(true);
  });

  it('pasa a la sesión las reglas del proyecto registrado', async () => {
    boot([{ name: 'Uno', path: join(root, 'uno'), openWithoutCode: true, protectedBranches: ['dev'], rules: [{ match: 'x', action: 'deny', reason: 'r' }] }]);
    await tg.waitFor(/encendido/);
    tg.say('/proyectos');
    expect(await tg.waitFor(/Proyectos/)).toMatch(/Uno: rama main, limpio[\s\S]*Protegidas: main, dev · \/merge apagado/);
    tg.say('/conectar uno');
    await tg.waitFor(/Conectado/);
    expect(last().opts).toMatchObject({ protectedBranches: ['dev'], extraRules: [{ action: 'deny' }] });
    tg.say('/merge');
    await tg.waitFor(/merge está apagado/);
  });

  it('con cambios sin commit ofrece un worktree y manda ahí la tarea', async () => {
    writeFileSync(join(root, 'uno', 'a.txt'), 'sin commit');
    boot();
    await tg.waitFor(/encendido/);
    tg.say('/nueva uno mejorar login');
    await tg.waitFor(/1 archivo\(s\) con cambios sin commit/);
    expect(sessions).toHaveLength(0);
    tg.click('Usar worktree');
    await tg.waitFor(/Conectado a .*\.worktrees/);
    await until(() => { expect(last().messages).toEqual(['mejorar login']); });
    expect(git(last().projectRoot, 'branch', '--show-current')).toMatch(/^omni\/\d{4}-\d\d-\d\d-mejorar-login$/);
    // Un clic repetido no abre otra sesión.
    tg.click('Seguir aquí');
    tg.say('/estado');
    await tg.waitFor(/Estado/);
    expect(sessions).toHaveLength(1);
  });

  it('ignora a otros chats', async () => {
    boot();
    await tg.waitFor(/encendido/);
    tg.say('/conectar uno', 666);
    await tg.waitFor(/Alguien intentó/);
    expect(sessions).toHaveLength(0);
  });
});

describe('reinicios', () => {
  it('reabre sin hablarle a Claude, baja absoluto y continúa al pulsar', async () => {
    store.setSession(saved({ level: 'absoluto', busy: true, pending: ['permiso Bash $ git push'], model: 'opus' }));
    tg.pendingAtBoot = 3;
    boot();
    const msg = await tg.waitFor(/reabrí tu sesión/);
    expect(msg).toMatch(/a medias[\s\S]*git push[\s\S]*intermedio[\s\S]*3 mensaje/);
    expect(last().opts).toMatchObject({ resumeId: 'abc-123', level: 'intermedio', model: 'opus' });
    expect(last().messages).toEqual([]);
    tg.click('Continuar');
    await until(() => { expect(last().messages).toHaveLength(1); });
    tg.click('Continuar');
    tg.say('/estado');
    await tg.waitFor(/Estado/);
    expect(last().messages).toHaveLength(1);
  });

  it('un permiso pendiente queda anotado, y su botón viejo no aprueba nada tras reiniciar', async () => {
    boot();
    await tg.waitFor(/encendido/);
    tg.say('/nueva uno sube la rama');
    await until(() => { expect(sessions[0]?.busy).toBe(true); });
    const ac = new AbortController();
    const answers: PermissionAnswer[] = [];
    void last().hooks.askPermission({ toolName: 'Bash', input: { command: 'git push' }, level: 'intermedio', reason: 'r', sensitive: false, fromSubagent: false }, ac.signal).then((a) => answers.push(a));
    await tg.waitFor(/Permiso/);
    tg.say('/reiniciar');
    await until(() => { expect(running[0]?.exit).toBe(RESTART_CODE); });
    await running[0]?.done;
    expect(answers).toEqual([{ kind: 'cancelled' }]);
    expect(store.getSession()).toMatchObject({ busy: true, sessionId: 'sesion-1', pending: ['permiso Bash $ git push'] });

    boot();
    await tg.waitFor(/Caducó.*git push/);
    tg.click('Aprobar');
    tg.say('/estado');
    await tg.waitFor(/Estado/);
    expect(last().messages).toEqual([]);
  });

  it('tras /stop no reabre nada', async () => {
    boot();
    await tg.waitFor(/encendido/);
    tg.say('/conectar uno');
    await tg.waitFor(/Conectado/);
    expect(store.getSession()).not.toBeNull();
    tg.say('/stop');
    await tg.waitFor(/Sesión cerrada/);
    expect(store.getSession()).toBeNull();
  });

  it('tras /panico no reabre nada y queda el candado', async () => {
    const run = boot();
    await tg.waitFor(/encendido/);
    tg.say('/conectar uno');
    await tg.waitFor(/Conectado/);
    tg.say('/panico');
    await until(() => { expect(run.exit).toBe(2); });
    await run.done;
    await until(() => { expect(store.getSession()).toBeNull(); });
    expect(store.getLock()).not.toBeNull();
  });
});

describe('topes', () => {
  const start = async (): Promise<FakeSession> => {
    boot();
    await tg.waitFor(/encendido/);
    tg.say('/nueva uno tarea');
    await until(() => { expect(sessions[0]?.busy).toBe(true); });
    return last();
  };
  const endTurn = (s: FakeSession, costUsd: number, isError = false): Promise<void> => {
    s.busy = false;
    return s.hooks.onTurnEnd({ subtype: isError ? 'error_during_execution' : 'success', durationMs: 1000, costUsd, isError });
  };

  const poll = (cost: number): Promise<void> => {
    last().costUsd = cost;
    return (running[0]?.bot as unknown as { pollCost(): Promise<void> }).pollCost();
  };

  it('al pasar el tope deja terminar la tarea y después pregunta; al seguir sube el tope', async () => {
    const s = await start();
    await poll(19);
    await poll(20.5);
    await poll(25);
    await tg.waitFor(/Dejo que Claude termine/);
    expect(s.interrupts).toBe(0);
    await endTurn(s, 26);
    await tg.waitFor(/terminó su turno.*\$26\.00/);
    expect(s.interrupts).toBe(0);
    expect(tg.sent.filter((m) => /Dejo que Claude termine/.test(m.text))).toHaveLength(1);
    tg.say('esto espera');
    await tg.waitFor(/En pausa/);
    tg.click('Seguir');
    await until(() => { expect(s.messages).toEqual(['tarea', 'esto espera']); });
    await endTurn(s, 45);
    await tg.waitFor(/Listo/, 2);
    await endTurn(s, 46);
    await tg.waitFor(/terminó su turno.*\$46\.00/);
  });

  it('si se descontrola corta, guarda el avance sin pedir permiso y queda en pausa', async () => {
    vi.stubEnv('USERPROFILE', root);
    const s = await start();
    await poll(30);
    expect(s.interrupts).toBe(1);
    await endTurn(s, 30, true);
    await until(() => { expect(s.messages[1]).toMatch(/Guarda el avance/); });
    const memory = claudeMemoryDir(s.projectRoot);
    expect(memory.startsWith(root)).toBe(true);
    const ask = (file: string): Promise<PermissionAnswer> =>
      s.hooks.askPermission({ toolName: 'Write', input: { file_path: file, content: 'x' }, level: 'basico', reason: 'r', sensitive: false, fromSubagent: false }, AbortSignal.timeout(500));
    await expect(ask(join(memory, 'handoff.md'))).resolves.toEqual({ kind: 'approve' });
    await expect(ask(join(memory, '..', '..', 'settings.json'))).resolves.toEqual({ kind: 'cancelled' });
    mkdirSync(memory, { recursive: true });
    writeFileSync(join(memory, 'handoff.md'), 'x');
    await endTurn(s, 31);
    await tg.waitFor(/Avance guardado\. Dejé la sesión en pausa/);
    expect(s.isClosed).toBe(false);
  });

  it('Guardar y cerrar no cierra si el handoff no se escribió', async () => {
    vi.stubEnv('USERPROFILE', root);
    const s = await start();
    await endTurn(s, 21);
    await tg.waitFor(/terminó su turno/);
    tg.click('Guardar avance');
    await until(() => { expect(s.messages).toHaveLength(2); });
    await endTurn(s, 22);
    await tg.waitFor(/No pude confirmar/);
    expect(s.isClosed).toBe(false);
    tg.click('Guardar avance');
    await until(() => { expect(s.messages).toHaveLength(3); });
    const memory = claudeMemoryDir(s.projectRoot);
    mkdirSync(memory, { recursive: true });
    writeFileSync(join(memory, 'handoff.md'), 'x');
    await endTurn(s, 23);
    await tg.waitFor(/Avance guardado en la memoria/);
    await until(() => { expect(s.isClosed).toBe(true); });
  });

  it('el límite de uso corta el turno, avisa una vez y vuelve a funcionar otro día', async () => {
    const s = await start();
    const reset = Math.floor(Date.now() / 1000) + 3600;
    await s.hooks.onUsageLimit('five_hour', reset);
    await s.hooks.onRateLimit({ status: 'rejected', rateLimitType: 'five_hour', resetsAt: reset });
    await endTurn(s, 1, true);
    await tg.waitFor(/ventana de 5 horas.*Pausé/);
    expect(s.interrupts).toBe(1);
    expect(store.getSession()).toMatchObject({ paused: true, limitUntil: reset * 1000 });
    tg.say('/seguir');
    await tg.waitFor(/Reanudado/);
    expect(tg.sent.filter((m) => /Llegaste al límite/.test(m.text))).toHaveLength(1);
    expect(tg.sent.some((m) => /terminó con error/.test(m.text))).toBe(false);
    await s.hooks.onRateLimit({ status: 'rejected', rateLimitType: 'five_hour', resetsAt: reset + 18_000 });
    await tg.waitFor(/Llegaste al límite/, 2);
    expect(s.interrupts).toBe(2);
  });

  it('avisa cuando el límite se libera, incluso tras un reinicio', async () => {
    store.setSession(saved({ paused: true, limitUntil: Date.now() - 120_000 }));
    boot();
    await tg.waitFor(/Ya se liberó/);
    expect(last().messages).toEqual([]);
    tg.click('Seguir');
    await until(() => { expect(last().messages).toHaveLength(1); });
  });
});

describe('código para abrir proyectos', () => {
  it('lo piden todos, también los registrados, salvo openWithoutCode; en las raíces extra solo se ofrecen repos git', async () => {
    store.setTotp(TOTP_SECRET, 0);
    mkdirSync(join(root, '.escritorio', 'personal'), { recursive: true });
    makeRepo(join('.escritorio', 'curso'));
    boot([{ name: 'uno', path: join(root, 'uno') }, { name: 'dos', path: join(root, 'dos'), openWithoutCode: true }]);
    await tg.waitFor(/encendido/);
    tg.say('/conectar');
    await tg.waitFor(/Qué proyecto abro/);
    expect(tg.sent.at(-1)?.buttons.map((b) => b.text)).toEqual(['🔑 uno', '🔓 dos', '🔑 curso']);
    tg.click('curso');
    await tg.waitFor(/Código de tu app.*abrir curso/);
    tg.say('no');
    await tg.waitFor(/No abrí nada/);
    tg.say('/conectar uno');
    await tg.waitFor(/Código de tu app.*abrir uno/);
    tg.say('no');
    await tg.waitFor(/No abrí nada/, 2);
    expect(sessions).toHaveLength(0);
    tg.say('/nueva curso explica el código');
    await tg.waitFor(/Código de tu app/, 3);
    tg.say(totpCode(TOTP_SECRET, Math.floor(Date.now() / 30_000)));
    await tg.waitFor(/Conectado a .*curso/);
    await until(() => { expect(last().messages).toEqual(['explica el código']); });
  });

  it('sin TOTP configurado no se abren', async () => {
    boot([]);
    await tg.waitFor(/encendido/);
    tg.say('/conectar uno');
    await tg.waitFor(/omni totp/);
    expect(sessions).toHaveLength(0);
  });
});

describe('bloqueo de madrugada', () => {
  const nightNow = (): string => {
    const h = new Date().getHours();
    return `${h}-${(h + 2) % 24}`;
  };

  it('retiene la orden hasta el código, y /pausa y /stop pasan sin él', async () => {
    store.setTotp(TOTP_SECRET, 0);
    boot(undefined, nightNow());
    await tg.waitFor(/encendido/);
    tg.say('/stop');
    await tg.waitFor(/No hay sesión activa/);
    tg.say('/conectar uno');
    await tg.waitFor(/Código de tu app.*madrugada/);
    tg.say('/conectar dos');
    tg.say('000');
    await tg.waitFor(/Código incorrecto/);
    expect(sessions).toHaveLength(0);
    tg.say(totpCode(TOTP_SECRET, Math.floor(Date.now() / 30_000)));
    await tg.waitFor(/Desbloqueado/);
    await tg.waitFor(/Conectado a .*uno/);
    tg.say('hola');
    await until(() => { expect(last().messages).toEqual(['hola']); });
    expect(sessions).toHaveLength(1);
  });

  it('un botón de aprobar tampoco vale sin código', async () => {
    store.setTotp(TOTP_SECRET, 0);
    store.setSession(saved({ busy: true }));
    boot(undefined, nightNow());
    await tg.waitFor(/reabrí tu sesión/);
    tg.click('Continuar');
    await tg.waitFor(/Código de tu app/);
    tg.say('no');
    await tg.waitFor(/Sigue bloqueado/);
    expect(last().messages).toEqual([]);
  });
});

describe('red caída', () => {
  it('un permiso pedido sin Wi-Fi llega al volver la red y se puede aprobar', async () => {
    boot();
    await tg.waitFor(/encendido/);
    tg.say('/conectar uno');
    await tg.waitFor(/Conectado/);
    tg.offline = true;
    const answer = last().hooks.askPermission({ toolName: 'Bash', input: { command: 'pnpm add x' }, level: 'basico', reason: 'r', sensitive: false, fromSubagent: false }, new AbortController().signal);
    await new Promise((r) => setTimeout(r, 1500));
    tg.offline = false;
    await tg.waitFor(/pnpm add x/);
    tg.click('Aprobar');
    await expect(answer).resolves.toEqual({ kind: 'approve' });
  });
});

describe('/merge desde Telegram', () => {
  const setup = async (testScript: string): Promise<string> => {
    const remote = join(root, 'remoto.git');
    const repo = join(root, 'uno');
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
    git(repo, 'remote', 'add', 'origin', remote);
    git(repo, 'push', '-q', 'origin', 'main');
    git(repo, 'checkout', '-q', '-b', 'omni/x');
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'x', scripts: { test: testScript } }));
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'feat: x');
    store.setTotp(TOTP_SECRET, 0);
    boot([{ name: 'uno', path: repo, allowMerge: true, openWithoutCode: true }]);
    await tg.waitFor(/encendido/);
    tg.say('/conectar uno');
    await tg.waitFor(/Conectado/);
    tg.say('/merge');
    return remote;
  };

  it('con tests en verde y código correcto integra en la base', async () => {
    const remote = await setup('node -e 0');
    const before = git(remote, 'rev-parse', 'main');
    await tg.waitFor(/omni\/x → main/);
    await tg.waitFor(/Código de tu app/);
    expect(git(remote, 'rev-parse', 'main')).toBe(before);
    tg.say(totpCode(TOTP_SECRET, Math.floor(Date.now() / 30_000)));
    await tg.waitFor(/Merge hecho/);
    expect(git(remote, 'log', '-1', '--format=%s', 'main')).toBe('chore(merge): integra omni/x');
  });

  it('con tests en rojo no pide código ni toca la base', async () => {
    const remote = await setup('node -e "process.exit(1)"');
    await tg.waitFor(/No hice el merge: falló test/);
    expect(git(remote, 'log', '--format=%s', 'main')).toBe('inicio');
    expect(tg.sent.some((s) => /Código de tu app/.test(s.text))).toBe(false);
  });
});
