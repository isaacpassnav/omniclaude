/**
 * Bot de Telegram de omniclaude: allowlist, comandos, botones y puente con la sesión de Claude.
 */
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { randomInt } from 'node:crypto';
import { Bot, InlineKeyboard, type Context } from 'grammy';
import { listSessions, type SDKRateLimitInfo } from '@anthropic-ai/claude-agent-sdk';
import type { AppConfig } from '../config/env.js';
import type { AuditLog } from '../audit/audit.js';
import { parseDotEnv, type Redactor } from '../security/redact.js';
import { RateGuard } from '../security/guard.js';
import { nightEnd } from '../security/night.js';
import { verifyTotp } from '../security/totp.js';
import { backupFile, CheckpointStore, type Change } from '../checkpoint/checkpoint.js';
import { TurnGuard } from '../checkpoint/turnGuard.js';
import { availableChecks, runChecks, type CheckResult } from '../verify/verify.js';
import { assess } from '../policy/risk.js';
import type { AwakeState, KeepAwake } from '../system/keepAwake.js';
import type { SavedSession, StateStore } from '../state/store.js';
import type { Project, ProjectRegistry } from '../projects/registry.js';
import { ensurePushGuard } from '../projects/pushGuard.js';
import { createWorktree } from '../projects/worktree.js';
import { assertUnchanged, executeMerge, MergeError, planMerge } from '../projects/merge.js';
import { PendingRegistry } from '../bridge/pending.js';
import { LEVELS, type Decision, type Level } from '../policy/types.js';
import { isProtectedBranch } from '../policy/branches.js';
import { isInside, resolvePath } from '../policy/paths.js';
import {
  claudeMemoryDir,
  ClaudeSession,
  readBranch,
  type PermissionAnswer,
  type PermissionRequest,
  type Question,
  type SessionHooks,
  type SessionLike,
  type SessionOptions,
} from '../claude/session.js';
import { detectNumberedOptions, truncate } from './format.js';
import { Outbox } from './outbox.js';

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
const MODEL_RE = /^(opus|sonnet|haiku|fable|claude-[a-z0-9.-]+)(\[1m\])?$/i;
const COMMANDS: [string, string][] = [
  ['conectar', 'Elegir proyecto y abrir sesión'],
  ['proyectos', 'Proyectos registrados y su estado'],
  ['nueva', '<proyecto> <tarea> — conectar y mandar tarea'],
  ['estado', 'Sesión, nivel, pendientes y uso'],
  ['nivel', 'basico | intermedio | absoluto'],
  ['usage', 'Uso del plan y de la sesión'],
  ['model', 'opus | sonnet | haiku | fable'],
  ['effort', 'low | medium | high | xhigh | max'],
  ['resume', 'Retomar una sesión anterior'],
  ['clear', 'Conversación nueva (misma sesión)'],
  ['compact', 'Resumir la conversación'],
  ['rollback', 'Volver a un punto de restauración'],
  ['merge', 'Integrar la rama en la base (si el proyecto lo permite)'],
  ['pausa', 'Pausar y retener mis mensajes'],
  ['seguir', 'Reanudar'],
  ['stop', 'Cortar y cerrar la sesión'],
  ['soltar', 'Cerrar aquí y seguir en la laptop'],
  ['vscode', 'Abrir el proyecto en VS Code'],
  ['log', 'Últimas líneas del log'],
  ['reiniciar', 'Reiniciar el bot y reabrir la sesión'],
  ['panico', 'Apagar todo y bloquear el bot'],
  ['ayuda', 'Lista de comandos'],
];

/** Variables del bot que no se pasan a Claude ni a los scripts del proyecto. */
const STRIP_ENV = ['TELEGRAM_TOKEN', 'STATE_DIR'];
/** Códigos incorrectos seguidos que activan el candado. */
const MAX_CODE_FAILURES = 5;
/** Código de salida que le pide al lanzador volver a levantar el bot. */
export const RESTART_CODE = 10;
/** Lo que frena al bot no pide código de madrugada. */
const BRAKE_RE = /^\/(panico|stop|pausa)(@\w+)?(\s|$)/i;
/** Tiempo en que un código ya aceptado sirve también para abrir un proyecto. */
const CODE_REUSE_MS = 120_000;
/** Pasado el tope de costo, cuánto más (fracción del tope) puede gastar Claude para terminar. */
const COST_GRACE = 0.5;
/** Cuánto puede gastar (fracción del tope) guardando el avance. */
const SAVE_BUDGET = 0.25;
const TICK_MS = 5_000;
/** Cada cuánto se consulta el costo mientras Claude trabaja. */
const COST_POLL_MS = 60_000;
/** Margen tras la hora anunciada para dar el límite por liberado. */
const LIMIT_GRACE_MS = 60_000;
/** Un hueco así entre dos latidos solo se explica porque la laptop se suspendió. */
const SUSPEND_GAP_MS = 90_000;

const AWAKE_TEXT: Record<AwakeState, string> = {
  awake: 'Laptop: enchufada, no se suspende',
  battery: '⚠️ Laptop en batería: puede suspenderse',
  error: '⚠️ Laptop: no pude evitar la suspensión',
  off: 'Laptop: sin control de suspensión',
};

/** Dependencias del bot. */
export interface BotDeps {
  config: AppConfig;
  store: StateStore;
  audit: AuditLog;
  redactor: Redactor;
  awake: KeepAwake;
  registry: ProjectRegistry;
  /** Se llama al apagar por /panico. */
  onShutdown: (code: number) => void;
  /** Solo para tests: sesión falsa y servidor de Telegram falso. */
  createSession?: (opts: SessionOptions, hooks: SessionHooks) => SessionLike;
  apiRoot?: string;
}

/** Bot de Telegram + orquestación de la sesión de Claude. */
export class OmniBot {
  private readonly bot: Bot;
  private readonly outbox: Outbox;
  private readonly pending = new PendingRegistry();
  private readonly guard: RateGuard;
  private owner: number | null;
  private readonly pairingCode = String(randomInt(100000, 1000000));
  private session: SessionLike | null = null;
  /** Carpeta de trabajo: el proyecto o un worktree suyo. */
  private project: string | null = null;
  private projectDef: Project | null = null;
  /** Elección pendiente sobre un repo con cambios sin commit. */
  private proposal: { id: string; project: Project; task: string } | null = null;
  /** Sesión reabierta tras un reinicio que espera Continuar o Cerrar. */
  private restored: SessionLike | null = null;
  /** Al apagar, la sesión guardada se conserva para reabrirla. */
  private stopping = false;
  private lastSaved: string | null = null;
  private tickTimer: NodeJS.Timeout | null = null;
  private lastTick = Date.now();
  private lastContact: Date | null = null;
  private readonly bootedAt = new Date();
  private level: Level;
  private paused = false;
  private held: string[] = [];
  private freeTextId: string | null = null;
  private lastRateLimit: SDKRateLimitInfo | null = null;
  private warnedWindows = new Set<string>();
  /** Límite de uso vigente: cuándo se libera (ms). */
  private limitUntil: number | null = null;
  /** Costo al que la sesión vuelve a pedir permiso para seguir. */
  private costStop = 0;
  private lastCost = 0;
  private lastCostPoll = 0;
  private costPollFailed = false;
  /** Ya se avisó que se pasó el tope y se deja terminar la tarea. */
  private costNoticed = false;
  /** Se cortó el turno por costo: al terminar se guarda el avance. */
  private cutting = false;
  /** Claude está escribiendo el handoff; al acabar se pausa o se cierra. */
  private saving: { then: 'pause' | 'close'; since: number; ceiling: number } | null = null;
  /** Identifica los botones Seguir/Cerrar vigentes. */
  private resumeToken: string | null = null;
  private projectListing: string[] = [];
  private resumeListing: string[] = [];
  private lastOptions: string[] = [];
  private sessionTimer: NodeJS.Timeout | null = null;
  private lastForeignNotice = 0;
  /** El último envío fue un /comando de Claude Code: su fin de turno no se anuncia. */
  private quietTurn = false;
  /** La próxima respuesta de texto es un código: no se audita y se borra del chat. */
  private freeTextSecret = false;
  /** Una sola espera de texto a la vez. */
  private textLock: Promise<unknown> = Promise.resolve();
  private codeFailures = 0;
  /** Fin de la franja nocturna ya desbloqueada con código. */
  private nightUnlocked: Date | null = null;
  private nightAsking = false;
  private lastCodeAt = 0;
  private turnGuard: TurnGuard | null = null;
  /** Verificación o restauración en curso: los mensajes se guardan hasta que termine. */
  private working: AbortController | null = null;
  private absoluteUntil: Date | null = null;
  private absoluteTimer: NodeJS.Timeout | null = null;
  /** Avisos para Claude que van con el próximo mensaje. */
  private notes: string[] = [];

  constructor(private readonly deps: BotDeps) {
    const { config } = deps;
    this.bot = new Bot(config.TELEGRAM_TOKEN, deps.apiRoot ? { client: { apiRoot: deps.apiRoot } } : {});
    this.bot.api.config.use(async (prev, method, payload, signal) => {
      const res = await prev(method, payload, signal);
      this.lastContact = new Date();
      return res;
    });
    this.owner = deps.store.getOwner();
    this.level = config.defaultLevel;
    this.guard = new RateGuard(config.ABUSE_MAX_PER_MIN);
    this.outbox = new Outbox(this.bot.api, () => this.owner, deps.redactor, deps.audit);
    this.routes();
  }

  /** Arranca el long polling. Resuelve cuando el bot se detiene. */
  async start(): Promise<void> {
    if (this.owner === null) {
      console.log(`\n🔑 Código de emparejamiento: ${this.pairingCode}\n   En Telegram envía al bot:  /start ${this.pairingCode}\n`);
    }
    await this.bot.api.setMyCommands(COMMANDS.map(([command, description]) => ({ command, description })));
    const missed = (await this.bot.api.getWebhookInfo()).pending_update_count;
    await this.bot.start({
      drop_pending_updates: true,
      onStart: (me) => {
        console.log(`omniclaude escuchando como @${me.username} (raíz: ${this.deps.config.WORKDEV_ROOT}).`);
        this.detach(this.announce(missed));
      },
    });
  }

  /** Avisa que el bot arrancó y reabre la sesión que estaba abierta, sin mandarle nada a Claude. */
  private async announce(missed: number): Promise<void> {
    const saved = this.deps.store.getSession();
    const lost = missed > 0 ? `\n📭 Llegaron ${missed} mensaje(s) con el bot apagado y no los procesé: repítelos si hacen falta.` : '';
    const usable = saved && this.owner !== null && this.deps.registry.isAllowed(saved.dir) && existsSync(saved.dir);
    if (usable) await this.restore(saved, lost);
    else await this.outbox.now(`🟢 omniclaude encendido. /conectar para empezar.${lost}`);
    this.lastTick = Date.now();
    this.tick();
    this.tickTimer = setInterval(() => {
      this.tick();
    }, TICK_MS);
  }

  private async restore(saved: SavedSession, lost: string): Promise<void> {
    // Absoluto pide código cada vez: un reinicio no lo hereda.
    this.level = saved.level === 'absoluto' ? 'intermedio' : saved.level;
    await this.openSession(this.deps.registry.forPath(saved.project), saved.dir, {
      ...(saved.sessionId ? { resumeId: saved.sessionId } : {}),
      ...(saved.model ? { model: saved.model } : {}),
    });
    this.restored = this.session;
    this.paused = saved.paused;
    this.limitUntil = saved.limitUntil;
    const lines = ['🟢 El bot se reinició y reabrí tu sesión. Claude no hará nada hasta que se lo digas.'];
    if (saved.busy) lines.push('Estaba trabajando: el turno quedó a medias.');
    if (saved.pending.length > 0) lines.push(`Caducó lo que esperaba tu respuesta: ${saved.pending.join('; ')}. Si continúas, Claude lo vuelve a pedir.`);
    if (saved.level === 'absoluto') lines.push('Absoluto se apagó: estás en intermedio.');
    if (saved.paused) lines.push('Sigue en pausa.');
    lines.push('Si ya la retomaste en la laptop, pulsa Cerrar.');
    await this.outbox.now(lines.join('\n') + lost, new InlineKeyboard().text('▶️ Continuar', 's:c').text('⏹️ Cerrar', 's:x'));
  }

  /** Latido: guarda el estado, detecta suspensiones y vence por hora de reloj. */
  private tick(): void {
    const now = Date.now();
    const gap = now - this.lastTick;
    this.lastTick = now;
    if (gap > SUSPEND_GAP_MS) {
      this.deps.audit.write('session', { event: 'suspended', seconds: Math.round(gap / 1000) });
      void this.outbox.now(`😴 La laptop estuvo suspendida unos ${Math.round(gap / 60_000)} min. Ya estoy de vuelta.`);
    }
    this.pending.expireOverdue();
    if (this.absoluteUntil && now >= this.absoluteUntil.getTime()) this.expireAbsolute();
    if (this.limitUntil !== null && now >= this.limitUntil + LIMIT_GRACE_MS) {
      this.limitUntil = null;
      if (this.session && this.paused) void this.outbox.now('🔋 Ya se liberó el límite de uso. ¿Sigo?', this.resumeKeyboard());
    }
    if (now - this.lastCostPoll >= COST_POLL_MS) {
      this.lastCostPoll = now;
      this.detach(this.pollCost());
    }
    this.persist();
    try {
      this.deps.store.setHeartbeat(this.lastContact);
    } catch (err) {
      console.error('No pude escribir el latido:', errorText(err)); // otro proceso lo está leyendo: se reintenta
    }
  }

  /** Guarda la sesión abierta si cambió algo. */
  private persist(): void {
    if (this.stopping) return;
    const s = this.session;
    const saved: SavedSession | null =
      s && !s.isClosed && this.project && this.projectDef
        ? {
            project: this.projectDef.path,
            dir: this.project,
            sessionId: s.sessionId,
            level: this.level,
            model: s.model ?? null,
            paused: this.paused,
            busy: s.busy || s.runningAgents > 0,
            pending: this.pending.list().map((p) => p.label),
            limitUntil: this.limitUntil,
          }
        : null;
    const json = JSON.stringify(saved);
    if (json === this.lastSaved) return;
    try {
      this.deps.store.setSession(saved);
      this.lastSaved = json;
    } catch (err) {
      this.deps.audit.write('error', { where: 'estado', message: errorText(err) }); // se reintenta en el próximo latido
    }
  }

  /** Detiene el bot y cierra la sesión (queda guardada para reabrirla). */
  async stop(reason: string): Promise<void> {
    this.persist();
    this.stopping = true;
    if (this.tickTimer) clearInterval(this.tickTimer);
    this.pending.cancelAll();
    this.working?.abort();
    if (this.absoluteTimer) clearTimeout(this.absoluteTimer);
    if (this.sessionTimer) clearTimeout(this.sessionTimer);
    await this.session?.close(reason);
    await this.bot.stop();
  }

  // -------------------------------------------------------------------------
  // Rutas
  // -------------------------------------------------------------------------

  private routes(): void {
    const { bot } = this;

    bot.command('start', async (ctx) => {
      if (this.owner !== null) {
        if (ctx.chat.id === this.owner) await ctx.reply('Ya estás emparejado. /ayuda para ver comandos.');
        else this.foreign(ctx, 'start');
        return;
      }
      if (ctx.chat.type !== 'private' || ctx.match.trim() !== this.pairingCode) {
        this.deps.audit.write('security', { event: 'pairing_rejected', chat: ctx.chat.id });
        console.warn(`Emparejamiento rechazado desde chat ${ctx.chat.id}`);
        return;
      }
      this.owner = ctx.chat.id;
      this.deps.store.setOwner(ctx.chat.id);
      this.deps.audit.write('security', { event: 'paired', chat: ctx.chat.id });
      console.log(`✅ Emparejado con chat ${ctx.chat.id}`);
      await ctx.reply('✅ Emparejado. Usa /conectar para elegir un proyecto.');
    });

    // Allowlist + detector de abuso.
    bot.use(async (ctx, next) => {
      if (this.owner === null || ctx.chat?.id !== this.owner) {
        this.foreign(ctx, 'update');
        return;
      }
      if (this.guard.hit()) {
        await this.panic('detector de abuso: demasiados mensajes por minuto');
        return;
      }
      const end = this.nightLock();
      if (end && !this.passesNightLock(ctx.message?.text)) {
        if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text: '🌙 Primero el código.' }).catch(() => undefined);
        if (!this.nightAsking) this.detach(this.askNightCode(end, next));
        return;
      }
      await next();
    });

    bot.command('ayuda', (ctx) => ctx.reply(COMMANDS.map(([c, d]) => `/${c} — ${d}`).join('\n')));
    bot.command('conectar', (ctx) => this.cmdConnect(ctx.match.trim()));
    bot.command('proyectos', () => this.cmdProjects());
    bot.command('nueva', (ctx) => this.cmdNew(ctx.match.trim()));
    bot.command('estado', () => this.cmdStatus());
    bot.command('nivel', (ctx) => this.cmdLevel(ctx.match.trim()));
    bot.command('usage', () => this.cmdUsage());
    bot.command('model', (ctx) => this.cmdModel(ctx.match.trim()));
    bot.command('effort', (ctx) => this.cmdEffort(ctx.match.trim()));
    bot.command('resume', () => this.cmdResume());
    bot.command('clear', () => this.passthrough('/clear'));
    bot.command('compact', (ctx) => this.passthrough(`/compact ${ctx.match}`.trim()));
    bot.command('pausa', () => this.cmdPause());
    bot.command('seguir', () => this.cmdResumeWork());
    bot.command('stop', () => this.cmdStop());
    bot.command('soltar', () => this.cmdRelease());
    bot.command('vscode', () => this.cmdVscode());
    bot.command('log', () => this.cmdLog());
    bot.command('rollback', () => this.cmdRollback());
    bot.command('merge', () => {
      this.detach(this.mergeFlow());
    });
    bot.command('reiniciar', () => this.cmdRestart());
    bot.command('panico', () => this.panic('/panico desde Telegram'));

    bot.on('callback_query:data', (ctx) => this.onCallback(ctx));
    bot.on('message:text', (ctx) => this.onText(ctx.message.text, ctx.message.message_id));
    bot.on('message', (ctx) => ctx.reply('Por ahora solo entiendo texto.'));

    bot.catch((err) => {
      console.error('Error en el bot:', err.message);
      this.deps.audit.write('error', { where: 'bot', message: err.message });
    });
  }

  /** Fin de la franja nocturna si ahora hace falta el código, o null. Sin TOTP configurado no hay qué pedir. */
  private nightLock(): Date | null {
    const now = new Date();
    if (this.nightUnlocked && now < this.nightUnlocked) return null;
    return this.deps.store.getTotp() ? nightEnd(now, this.deps.config.NIGHT_LOCK) : null;
  }

  /** De madrugada solo pasan los frenos y el propio código. */
  private passesNightLock(text: string | undefined): boolean {
    if (text === undefined) return false;
    return BRAKE_RE.test(text) || (this.freeTextId !== null && this.freeTextSecret && !text.startsWith('/'));
  }

  /** Pide el código y, si es correcto, ejecuta lo que había quedado retenido. */
  private async askNightCode(end: Date, resume: () => Promise<void>): Promise<void> {
    this.nightAsking = true;
    try {
      // Una respuesta de texto a medias bloquearía el pedido del código.
      if (this.freeTextId !== null && !this.freeTextSecret) this.pending.cancel(this.freeTextId);
      this.deps.audit.write('security', { event: 'night_lock' });
      const until = end.toLocaleTimeString('es-PE', { hour: '2-digit', minute: '2-digit' });
      if (!(await this.askCode(`usar el bot de madrugada (vale hasta las ${until})`))) {
        await this.outbox.now('🌙 Sigue bloqueado: no hice lo que pediste. Sin código solo funcionan /pausa, /stop y /panico.');
        return;
      }
      this.nightUnlocked = end;
    } finally {
      this.nightAsking = false;
    }
    await this.outbox.now('🌙 Desbloqueado.');
    await resume();
  }

  private foreign(ctx: Context, what: string): void {
    const chat = ctx.chat?.id ?? '?';
    const user = ctx.from?.username ?? ctx.from?.id ?? '?';
    this.deps.audit.write('ignored', { what, chat, user });
    console.warn(`Ignorado: ${what} de chat ${chat} (@${user})`);
    if (this.owner !== null && Date.now() - this.lastForeignNotice > 60_000) {
      this.lastForeignNotice = Date.now();
      void this.outbox.now(`👀 Alguien intentó usar el bot (chat ${chat}, @${user}). Lo ignoré.`);
    }
  }

  private async onText(text: string, messageId?: number): Promise<void> {
    if (this.freeTextId !== null && this.freeTextSecret) {
      const id = this.freeTextId;
      this.freeTextId = null;
      this.deps.audit.write('inbound', { text: '(código)' });
      if (messageId !== undefined && this.owner !== null) {
        await this.bot.api.deleteMessage(this.owner, messageId).catch(() => undefined);
      }
      this.pending.resolve(id, text);
      return;
    }
    this.deps.audit.write('inbound', { text });
    if (this.freeTextId !== null) {
      const id = this.freeTextId;
      this.freeTextId = null;
      this.pending.resolve(id, text);
      return;
    }
    if (!this.session || !this.project) {
      await this.outbox.now('No hay sesión activa. Usa /conectar para elegir un proyecto.');
      return;
    }
    if (this.paused) {
      this.held.push(text);
      await this.outbox.now(`⏸️ En pausa: guardé tu mensaje (${this.held.length}). /seguir para enviarlo.`);
      return;
    }
    if (this.saving || this.cutting) {
      this.held.push(text);
      await this.outbox.now('💾 Estoy guardando el avance: retuve tu mensaje.');
      return;
    }
    if (this.working) {
      this.held.push(text);
      await this.outbox.now('🔎 Estoy verificando el proyecto: envío tu mensaje al terminar.');
      return;
    }
    this.session.send(text);
  }

  private async onCallback(ctx: Context): Promise<void> {
    const data = ctx.callbackQuery?.data ?? '';
    const [kind = '', a = '', b = ''] = data.split(':');
    let accepted = false;

    if (kind === 'p' || kind === 'q') {
      accepted = this.pending.resolve(`${kind}:${a}`, b);
      if (accepted && !b.startsWith('t')) await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => undefined);
    } else if (kind === 'c') {
      const dir = this.projectListing[Number(a)];
      if (dir) {
        accepted = true;
        await this.connect(this.deps.registry.forPath(dir));
      }
    } else if (kind === 'r') {
      const id = this.resumeListing[Number(a)];
      if (id && this.project && this.projectDef) {
        accepted = true;
        const blocker = this.switchBlocker();
        if (blocker) await this.outbox.now(blocker);
        else await this.openSession(this.projectDef, this.project, { resumeId: id });
      }
    } else if (kind === 'w') {
      const p = this.proposal;
      if (p?.id === a) {
        accepted = true;
        this.proposal = null;
        await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => undefined);
        if (b === 'h') await this.openWithTask(p.project, p.project.path, p.task);
        else if (b === 'w') this.detach(this.openInWorktree(p.project, p.task));
        else await this.outbox.now('Cancelado: no abrí nada.');
      }
    } else if (kind === 'g') {
      if (a === this.resumeToken && this.session) {
        accepted = true;
        await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => undefined);
        if (b === 's') await this.cmdResumeWork();
        else if (b === 'v') await this.saveProgress('close');
        else await this.cmdStop();
      }
    } else if (kind === 's') {
      const s = this.restored;
      this.restored = null;
      if (s && this.session === s) {
        accepted = true;
        await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => undefined);
        if (a === 'c') {
          this.paused = false;
          s.send('El bot se reinició y tu turno pudo quedar a medias. Revisa el estado real (git status, archivos) antes de repetir nada y continúa. Si algo esperaba permiso o respuesta, vuelve a pedirlo.');
        } else {
          await s.close('cerrada tras el reinicio');
        }
      }
    } else if (kind === 'b' || kind === 'y' || kind === 'n') {
      accepted = true;
      await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => undefined);
      if (kind === 'b') this.detach(this.previewRollback(a));
      if (kind === 'y') this.detach(this.applyRollback(a));
    } else if (kind === 'o') {
      const label = this.lastOptions[Number(a)];
      if (label && this.session) {
        accepted = true;
        this.lastOptions = [];
        await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => undefined);
        await this.onText(`Opción ${Number(a) + 1}: ${label}`);
      }
    }
    await ctx.answerCallbackQuery(accepted ? {} : { text: 'Ya no está vigente.' }).catch(() => undefined);
  }

  // -------------------------------------------------------------------------
  // Proyecto y sesión
  // -------------------------------------------------------------------------

  /** Carpetas que se pueden abrir: primero las registradas. */
  private listProjects(): Project[] {
    const { registry, config } = this.deps;
    const root = config.WORKDEV_ROOT;
    const registered = registry.projects.filter((p) => existsSync(p.path));
    const folders = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
        .map((e) => join(dir, e.name))
        .sort((x, y) => x.localeCompare(y));
    // De las raíces extra solo se ofrecen repos git: el resto son carpetas personales.
    const extra = registry.extraRoots.filter((d) => existsSync(d)).flatMap((d) => folders(d).filter((f) => existsSync(join(f, '.git'))));
    const others = [...folders(root), ...extra].map((f) => registry.forPath(f)).filter((p) => !p.registered);
    return [...registered, ...others].slice(0, 40);
  }

  private async cmdConnect(name: string, task = ''): Promise<void> {
    const projects = this.listProjects();
    if (name) {
      const match = projects.find((p) => p.name.toLowerCase() === name.toLowerCase());
      if (!match) {
        await this.outbox.now(`No encontré "${name}". /conectar muestra lo que puedo abrir.`);
        return;
      }
      await this.connect(match, task);
      return;
    }
    this.projectListing = projects.map((p) => p.path);
    const kb = new InlineKeyboard();
    projects.forEach((p, i) => {
      kb.text(`${p.openWithoutCode ? '🔓' : '🔑'} ${truncate(p.name, 30)}`, `c:${i}`);
      if (i % 2 === 1) kb.row();
    });
    await this.outbox.now('📂 ¿Qué proyecto abro?\n🔑 pide tu código · 🔓 se abre directo', kb);
  }

  private async cmdNew(args: string): Promise<void> {
    const [name = '', ...task] = args.split(/\s+/);
    if (!name || task.length === 0) {
      await this.outbox.now('Uso: /nueva <proyecto> <tarea>');
      return;
    }
    await this.cmdConnect(name, task.join(' '));
  }

  /** Motivo por el que no se puede cambiar de sesión ahora, o null. */
  private switchBlocker(): string | null {
    if (this.idle()) return null;
    return `🚧 Claude está trabajando en ${this.projectDef?.name ?? this.project ?? 'otro proyecto'}: no abrí nada. Espera a que termine, o usa /pausa o /stop y repite.`;
  }

  private async connect(project: Project, task = ''): Promise<void> {
    const blocker = this.switchBlocker();
    if (blocker) {
      await this.outbox.now(blocker);
      return;
    }
    if (!this.deps.registry.isAllowed(project.path) || !existsSync(project.path)) {
      await this.outbox.now('Esa carpeta no existe o no está dentro de las raíces permitidas.');
      return;
    }
    // Esperar el código no puede frenar la recepción de mensajes: es uno de ellos.
    if (project.openWithoutCode) await this.prepare(project, task);
    else this.detach(this.unlockAndPrepare(project, task));
  }

  /** Todo proyecto se abre con el código TOTP, salvo los marcados `openWithoutCode`. */
  private async unlockAndPrepare(project: Project, task: string): Promise<void> {
    if (!this.deps.store.getTotp()) {
      await this.outbox.now(`🔒 Abrir ${project.name} pide código. En la laptop: omni totp`);
      return;
    }
    // Un código recién aceptado (p. ej. el de madrugada) vale también para esto: no se puede repetir.
    if (Date.now() - this.lastCodeAt > CODE_REUSE_MS && !(await this.askCode(`abrir ${project.name}`))) {
      await this.outbox.now('No abrí nada.');
      return;
    }
    this.deps.audit.write('security', { event: 'code_open', dir: project.path });
    const blocker = this.switchBlocker();
    if (blocker) await this.outbox.now(blocker);
    else await this.prepare(project, task);
  }

  /** Abre el proyecto; si tiene cambios sin commit, primero pregunta cómo. */
  private async prepare(project: Project, task: string): Promise<void> {
    const dir = project.path;
    const dirty = gitDirtyCount(dir);
    if (dirty > 0 && (await new CheckpointStore(dir).isSupported())) {
      const id = this.pending.newId();
      this.proposal = { id, project, task };
      const kb = new InlineKeyboard().text('📂 Seguir aquí', `w:${id}:h`).text('🌿 Usar worktree', `w:${id}:w`).row().text('Cancelar', `w:${id}:x`);
      await this.outbox.now(
        `⚠️ ${project.name} tiene ${dirty} archivo(s) con cambios sin commit (rama ${readBranch(dir) ?? '?'}).\n\n• Seguir aquí: Claude trabaja encima de esos cambios.\n• Worktree: copia aparte con una rama nueva desde ${project.baseBranch}; tus cambios no se tocan. No incluye .env ni node_modules.`,
        kb,
      );
      return;
    }
    await this.openWithTask(project, dir, task);
  }

  private async openWithTask(project: Project, dir: string, task: string): Promise<void> {
    const blocker = this.switchBlocker();
    if (blocker) {
      await this.outbox.now(blocker);
      return;
    }
    await this.openSession(project, dir);
    if (task) this.session?.send(task);
  }

  private async openInWorktree(project: Project, task: string): Promise<void> {
    await this.outbox.now('🌿 Creando el worktree…');
    const wt = await createWorktree(project, this.deps.config.WORKDEV_ROOT, task, this.gitEnv());
    this.deps.audit.write('session', { event: 'worktree', ...wt });
    await this.outbox.now(`🌿 Rama ${wt.branch} (desde ${wt.from}) en ${wt.dir}\nNo la borro sola. Cuando ya no la uses, en la laptop:\ngit -C "${project.path}" worktree remove "${wt.dir}"`);
    await this.openWithTask(project, wt.dir, task);
  }

  private async cmdProjects(): Promise<void> {
    const { projects } = this.deps.registry;
    if (projects.length === 0) {
      await this.outbox.now('No hay proyectos registrados ("projects" en .omniclaude/reglas.json, en la laptop). /conectar abre cualquier carpeta con las reglas generales.');
      return;
    }
    const lines = projects.map((p) => {
      const mark = this.session && this.projectDef?.path === p.path ? '▶️' : '•';
      if (!existsSync(p.path)) return `${mark} ${p.name}: ⚠️ no existe la carpeta`;
      const branch = readBranch(p.path);
      const dirty = gitDirtyCount(p.path);
      const git = branch ? `rama ${branch}${dirty > 0 ? `, ${dirty} sin commit` : ', limpio'}` : 'sin git (no hay checkpoints ni absoluto)';
      return `${mark} ${p.name}: ${git}\n   Protegidas: ${[p.baseBranch, ...p.protectedBranches].join(', ')} · /merge ${p.allowMerge ? 'activado' : 'apagado'}`;
    });
    await this.outbox.now(`📁 Proyectos\n${lines.join('\n')}\n\n/nueva <proyecto> <tarea> para empezar.`);
  }

  private async openSession(project: Project, dir: string, opts: { resumeId?: string; model?: string } = {}): Promise<void> {
    const { resumeId, model } = opts;
    if (this.session) {
      const prev = this.session;
      this.session = null;
      await prev.close('cambio de proyecto o sesión');
    }
    this.pending.cancelAll();
    this.working?.abort();
    this.leaveAbsolute();
    this.notes = [];
    this.project = dir;
    this.projectDef = project;
    this.proposal = null;
    this.restored = null;
    this.paused = false;
    this.held = [];
    this.limitUntil = null;
    this.resumeToken = null;
    this.costStop = this.deps.config.MAX_SESSION_USD;
    this.lastCost = 0;
    this.costNoticed = false;
    this.cutting = false;
    this.saving = null;
    for (const d of new Set([dir, project.path])) this.loadProjectSecrets(d);

    const { config } = this.deps;
    const store = new CheckpointStore(dir);
    const hasGit = await store.isSupported();
    this.turnGuard = hasGit
      ? new TurnGuard(store, (scripts, signal) => runChecks(dir, scripts, this.childEnv(), config.CHECK_TIMEOUT_MIN * 60_000, signal))
      : null;
    const create = this.deps.createSession ?? ((o, h) => new ClaudeSession(o, h));
    const session = create(
      {
        projectRoot: dir,
        level: this.level,
        baseBranch: project.baseBranch,
        protectedBranches: project.protectedBranches,
        extraRules: project.rules,
        verifyScripts: project.verifyScripts,
        maxTurns: config.MAX_TURNS,
        stripEnv: STRIP_ENV,
        ...(resumeId ? { resumeId } : {}),
        ...(model ? { model } : {}),
      },
      this.sessionHooks(),
    );
    this.session = session;
    session.start();
    this.armSessionTimer(session);
    this.persist();
    this.deps.audit.write('session', { event: 'open', dir, resumeId, level: this.level });

    const branch = readBranch(dir);
    const dirty = gitDirtyCount(dir);
    const lines = [
      `🔌 Conectado a ${dir}`,
      `Rama: ${branch ?? '(no es repo git)'} · Nivel: ${this.level}`,
      resumeId ? `Retomando sesión ${resumeId.slice(0, 8)}…` : 'Sesión nueva. Escribe tu instrucción.',
    ];
    if (isProtectedBranch(branch, project.baseBranch, project.protectedBranches)) lines.push(`⚠️ Estás en ${branch ?? ''} (protegida): Claude creará una rama de trabajo antes de cambiar algo.`);
    if (!hasGit) lines.push('⚠️ No es la raíz de un repo git: aquí no hay checkpoints, /rollback ni nivel absoluto.');
    if (dirty > 0) lines.push(`⚠️ Hay ${dirty} archivo(s) con cambios sin commit.`);
    if (hasGit) lines.push(...(await this.guardPush(project, dir)));
    await this.outbox.now(lines.join('\n'));
  }

  /** Pone el hook pre-push si falta. Devuelve avisos para el dueño. */
  private async guardPush(project: Project, dir: string): Promise<string[]> {
    try {
      const status = await ensurePushGuard(dir, [project.baseBranch, ...project.protectedBranches], this.gitEnv());
      if (status === 'present') return [];
      this.deps.audit.write('security', { event: 'push_guard', dir, status });
      return status === 'installed'
        ? ['🛡️ Protegí el repo: aunque algo falle en el bot, Claude no puede subir a las ramas protegidas. A ti no te afecta.']
        : ['ℹ️ El repo tiene sus propios hooks y no los toqué: los push a ramas protegidas los bloquea solo el bot.'];
    } catch (err) {
      this.deps.audit.write('error', { where: 'pre-push', message: errorText(err) });
      return [`⚠️ No pude instalar la protección de push: ${errorText(err)}`];
    }
  }

  /** Registra los valores de los .env del proyecto en el redactor (nunca se envían). */
  private loadProjectSecrets(dir: string): void {
    const candidates: string[] = [];
    const scan = (d: string, depth: number): void => {
      let names: string[];
      try {
        names = readdirSync(d);
      } catch {
        return;
      }
      for (const n of names) {
        const p = join(d, n);
        if (/^\.env(\..+)?$/.test(n) && !/\.(example|sample|template)$/.test(n)) candidates.push(p);
        else if (depth > 0 && ['apps', 'packages', 'services'].includes(n)) {
          for (const sub of readdirSync(p)) scan(join(p, sub), 0);
        }
      }
    };
    scan(dir, 1);
    for (const f of candidates) {
      try {
        const values = Object.values(parseDotEnv(readFileSync(f, 'utf8'))).filter(
          (v) => !/^(true|false|\d+|https?:\/\/localhost.*)$/i.test(v),
        );
        this.deps.redactor.addKnownValues(values);
      } catch {
        // archivo ilegible: se ignora
      }
    }
  }

  private armSessionTimer(session: SessionLike): void {
    if (this.sessionTimer) clearTimeout(this.sessionTimer);
    this.sessionTimer = setTimeout(() => {
      if (this.session === session) {
        void this.outbox.now(`⏱️ La sesión llegó a ${this.deps.config.MAX_SESSION_MIN} min (tope). La cierro; /resume para retomarla.`);
        void session.close('duración máxima');
      }
    }, this.deps.config.MAX_SESSION_MIN * 60_000);
  }

  private sessionHooks(): SessionHooks {
    return {
      onText: async (text, fromSub) => {
        if (fromSub) {
          this.outbox.text(`🤖 [subagente]\n${truncate(text, 1500)}`);
          return;
        }
        const options = detectNumberedOptions(text);
        if (options.length > 0) {
          this.lastOptions = options;
          const kb = new InlineKeyboard();
          options.forEach((o, i) => kb.text(`${i + 1}. ${truncate(o, 30)}`, `o:${i}`).row());
          await this.outbox.now(text, kb);
          return;
        }
        this.outbox.text(text);
      },
      onCommandOutput: async (text) => {
        await this.outbox.now(`⌨️ ${text}`);
      },
      onProgress: (text) => {
        this.outbox.text(text);
        return Promise.resolve();
      },
      onTurnEnd: async (info) => {
        const quiet = this.quietTurn;
        this.quietTurn = false;
        this.trackCost(info.costUsd);
        if (this.cutting) {
          this.cutting = false;
          await this.saveProgress('pause');
          return;
        }
        if (this.saving) {
          await this.finishSaving(this.saving);
          return;
        }
        // Un corte pedido por la pausa ya se avisó, y los /comandos no se anuncian.
        const silent = info.isError ? this.paused : quiet;
        const secs = Math.round(info.durationMs / 1000);
        if (!silent) await this.outbox.now(info.isError ? `⚠️ El turno terminó con error (${info.subtype}) tras ${secs} s.` : `🏁 Listo (${secs} s).`);
        this.detach(this.settleTurn(!quiet && !info.isError));
      },
      onRateLimit: async (info) => {
        this.lastRateLimit = info;
        if (info.status === 'allowed') return;
        if (info.status === 'rejected') {
          await this.pauseForLimit(info.rateLimitType, info.resetsAt);
          return;
        }
        // Un aviso por ventana: al reiniciarse el límite se vuelve a avisar.
        const key = `${info.rateLimitType ?? '?'}:${info.resetsAt ?? 0}`;
        if (this.warnedWindows.has(key)) return;
        this.warnedWindows.add(key);
        const reset = info.resetsAt ? this.resetTime(info.resetsAt * 1000) : 'hora desconocida';
        await this.outbox.now(`⚠️ Cerca del límite de uso (${limitName(info.rateLimitType)}, ${pct(windowUtil(info))}). Se reinicia: ${reset}.`);
      },
      onUsageLimit: (type, resetsAt) => this.pauseForLimit(type, resetsAt),
      onClosed: async (reason) => {
        const s = this.session;
        if (s && s.isClosed) {
          this.session = null;
          this.persist();
          this.pending.cancelAll();
          this.working?.abort();
          this.leaveAbsolute();
          this.deps.audit.write('session', { event: 'closed', reason, sessionId: s.sessionId });
          const resume = s.sessionId ? `\nPara seguir en la laptop:\ncd "${s.projectRoot}"\nclaude --resume ${s.sessionId}` : '';
          await this.outbox.now(this.stopping && !this.deps.store.getLock() ? `⏹️ Bot apagándose (${reason}). Guardé la sesión y la reabro al volver.` : `⏹️ Sesión cerrada (${reason}).${resume}`);
        }
      },
      onPolicy: (toolName, input, decision) => {
        this.deps.audit.write('policy', { toolName, input, decision, level: this.session?.currentLevel ?? this.level });
      },
      beforeEffect: (toolName, input, decision) => this.beforeEffect(toolName, input, decision),
      promptContext: () => this.promptContext(),
      askPermission: (req, signal) => this.askPermission(req, signal),
      askQuestions: (qs, signal) => this.askQuestions(qs, signal),
    };
  }

  // -------------------------------------------------------------------------
  // Topes: costo y límite de uso
  // -------------------------------------------------------------------------

  private resumeKeyboard(offerSave = false): InlineKeyboard {
    this.resumeToken = this.pending.newId();
    const kb = new InlineKeyboard().text('▶️ Seguir', `g:${this.resumeToken}:s`);
    if (offerSave) kb.text('💾 Guardar avance y cerrar', `g:${this.resumeToken}:v`).row();
    return kb.text('⏹️ Cerrar sesión', `g:${this.resumeToken}:x`);
  }

  private resetTime(ms: number): string {
    return new Date(ms).toLocaleString('es-PE', { weekday: 'short', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  }

  /** Corta el turno: si no, Claude Code se queda reintentando hasta que se libere el límite. */
  private async pauseForLimit(type: string | undefined, resetsAt: number | undefined): Promise<void> {
    const session = this.session;
    if (!session) return;
    // El mismo límite llega varias veces (evento y reintentos): se avisa una sola.
    if (this.paused && this.limitUntil !== null) return;
    this.paused = true;
    this.limitUntil = resetsAt ? resetsAt * 1000 : null;
    this.persist();
    this.deps.audit.write('session', { event: 'usage_limit', type, resetsAt });
    await session.interrupt();
    if (resetsAt) await this.outbox.now(`🛑 Llegaste al límite de uso (${limitName(type)}). Pausé la sesión y guardo tus mensajes.\nSe libera: ${this.resetTime(resetsAt * 1000)}. Te aviso para seguir.`);
    else await this.outbox.now(`🛑 Llegaste al límite de uso (${limitName(type)}). Pausé la sesión. No sé cuándo se libera: mira /usage.`, this.resumeKeyboard());
  }

  /** Consulta el costo a mitad de turno, para frenar también una tarea larga. */
  private async pollCost(): Promise<void> {
    const session = this.session;
    if (!session || this.paused || (!session.busy && session.runningAgents === 0)) return;
    let cost: number;
    try {
      cost = await session.refreshCost();
    } catch (err) {
      // Sin consulta a mitad de turno queda el control al final de cada turno.
      if (!this.costPollFailed) this.deps.audit.write('error', { where: 'costo', message: errorText(err) });
      this.costPollFailed = true;
      return;
    }
    if (this.session === session) await this.checkCostLive(session, cost);
  }

  private trackCost(cost: number): void {
    if (cost < this.lastCost) {
      this.costStop = this.deps.config.MAX_SESSION_USD; // /clear reinicia la cuenta
      this.costNoticed = false;
    }
    this.lastCost = cost;
  }

  /** A mitad de turno: pasado el tope deja terminar, y solo corta si el gasto sigue creciendo. */
  private async checkCostLive(session: SessionLike, cost: number): Promise<void> {
    this.trackCost(cost);
    if (this.saving) {
      if (cost >= this.saving.ceiling) await session.interrupt(); // el fin de turno cierra el guardado
      return;
    }
    if (this.paused || this.cutting || cost < this.costStop) return;
    const hardStop = this.costStop + this.deps.config.MAX_SESSION_USD * COST_GRACE;
    if (cost >= hardStop) {
      this.cutting = true;
      this.deps.audit.write('session', { event: 'cost_cut', cost, limit: hardStop });
      await this.outbox.now(`💰 La sesión llegó a $${cost.toFixed(2)} estimados sin terminar. La corto y guardo el avance.`);
      const wasBusy = session.busy;
      await session.interrupt();
      // Con un turno en curso, su cierre dispara el guardado; si solo había subagentes, se lanza aquí.
      if (!wasBusy) {
        this.cutting = false;
        await this.saveProgress('pause');
      }
      return;
    }
    if (this.costNoticed) return;
    this.costNoticed = true;
    this.deps.audit.write('session', { event: 'cost_limit', cost, limit: this.costStop });
    await this.outbox.now(`💰 La sesión pasó de $${this.costStop.toFixed(0)} estimados. Dejo que Claude termine esta tarea y después te pregunto. Si llega a $${hardStop.toFixed(0)}, la corto y guardo el avance.`);
  }

  /** Tras cada turno: primero la verificación (que puede pedir correcciones) y luego el costo. */
  private async settleTurn(review: boolean): Promise<void> {
    if (review) await this.reviewTurn();
    if (!this.session || this.paused || this.saving || this.cutting || this.lastCost < this.costStop || !this.idle()) return;
    this.paused = true;
    this.persist();
    this.deps.audit.write('session', { event: 'cost_pause', cost: this.lastCost, limit: this.costStop });
    await this.outbox.now(
      `💰 Claude terminó su turno y la sesión va en $${this.lastCost.toFixed(2)} estimados (tope: $${this.costStop.toFixed(0)}). La pausé; con la suscripción no se te cobra.\n¿Sigo?`,
      this.resumeKeyboard(true),
    );
  }

  /** Le pide a Claude dejar un handoff en su memoria del proyecto, sin seguir con la tarea. */
  private async saveProgress(then: 'pause' | 'close'): Promise<void> {
    const session = this.session;
    if (!session) return;
    this.paused = false;
    this.resumeToken = null;
    this.saving = { then, since: Date.now(), ceiling: this.lastCost + this.deps.config.MAX_SESSION_USD * SAVE_BUDGET };
    const unread = this.held.length > 0 ? `\nMensajes del dueño que aún no leíste (inclúyelos):\n${this.held.join('\n')}` : '';
    if (then === 'close') this.held = [];
    await this.outbox.now('💾 Claude está guardando el avance…');
    session.send(
      `Guarda el avance para retomarlo en otra sesión y detente: no sigas con la tarea, no cambies código ni hagas commits.
Escribe con la herramienta Write un archivo handoff en ${claudeMemoryDir(session.projectRoot)} con: objetivo, qué quedó hecho, qué quedó a medias (rama y archivos), siguiente paso exacto y cómo verificarlo. Agrega o actualiza su línea en MEMORY.md de esa carpeta. No incluyas secretos.${unread}`,
    );
  }

  /** Comprueba que el handoff exista de verdad antes de darlo por guardado. */
  private async finishSaving(saving: NonNullable<OmniBot['saving']>): Promise<void> {
    this.saving = null;
    const session = this.session;
    if (!session || this.paused) return; // lo pausó el dueño o el límite de uso
    const saved = modifiedSince(claudeMemoryDir(session.projectRoot), saving.since);
    this.deps.audit.write('session', { event: 'handoff', saved });
    if (saved && saving.then === 'close') {
      await this.outbox.now('💾 Avance guardado en la memoria del proyecto. La próxima sesión lo leerá; con /resume retomas esta misma.');
      await session.close('avance guardado');
      return;
    }
    this.paused = true;
    this.persist();
    await this.outbox.now(
      saved
        ? `💾 Avance guardado. Dejé la sesión en pausa ($${this.lastCost.toFixed(2)} estimados). ¿Sigo?`
        : '⚠️ No pude confirmar que Claude guardara el avance. La conversación no se pierde: sigue en pausa y también se retoma con /resume. ¿Qué hago?',
      this.resumeKeyboard(!saved),
    );
  }

  // -------------------------------------------------------------------------
  // Permisos y preguntas
  // -------------------------------------------------------------------------

  private timeoutMs(): number {
    return this.deps.config.APPROVAL_TIMEOUT_MIN * 60_000;
  }

  private async askPermission(req: PermissionRequest, signal: AbortSignal): Promise<PermissionAnswer> {
    // El handoff lo pidió el bot: escribirlo en la memoria del proyecto no necesita otro permiso.
    const target = req.input['file_path'];
    if (this.saving && this.session && !req.sensitive && ['Write', 'Edit'].includes(req.toolName) && typeof target === 'string') {
      const root = this.session.projectRoot;
      if (isInside(resolvePath(target, root), claudeMemoryDir(root))) {
        this.deps.audit.write('approval_result', { toolName: req.toolName, target, answer: { kind: 'approve', by: 'handoff' } });
        return { kind: 'approve' };
      }
    }
    const id = this.pending.newId();
    const header = `🔐 Permiso · nivel ${req.level}${req.sensitive ? ' · ⚠️ SENSIBLE' : ''}${req.fromSubagent ? ' · (subagente)' : ''}`;
    const body = [header, `Herramienta: ${req.toolName}`, `Motivo: ${req.reason}`, '', describeInput(req.toolName, req.input), '', `Expira en ${this.deps.config.APPROVAL_TIMEOUT_MIN} min (sin respuesta = rechazo).`].join('\n');
    const kb = new InlineKeyboard().text('✅ Aprobar', `p:${id}:a`).text('❌ Rechazar', `p:${id}:r`).row().text('💬 Rechazar y explicar', `p:${id}:e`);
    this.deps.audit.write('approval_request', { id, toolName: req.toolName, input: req.input, reason: req.reason, sensitive: req.sensitive });
    // La espera se registra antes de enviar: un clic muy rápido no se pierde.
    const what = truncate(this.deps.redactor.redact(describeInput(req.toolName, req.input)).replace(/\s+/g, ' '), 80);
    const waiting = this.pending.wait<string>(`p:${id}`, `permiso ${req.toolName} ${what}`, this.timeoutMs(), signal);
    await this.outbox.now(body, kb);
    const r = await waiting;
    let answer: PermissionAnswer;
    if (!r.ok) {
      answer = r.reason === 'timeout' ? { kind: 'expired' } : { kind: 'cancelled' };
      if (r.reason === 'timeout') await this.outbox.now(`⌛ El permiso de ${req.toolName} expiró: rechazado.`);
    } else if (r.value === 'a') {
      const needsCode = req.sensitive && this.deps.store.getTotp() !== null;
      const confirmed = !needsCode || (await this.askCode(`aprobar ${req.toolName}`, signal));
      answer = confirmed ? { kind: 'approve' } : { kind: 'reject', explanation: 'no confirmó con el código' };
    } else if (r.value === 'e') {
      const why = await this.waitFreeText('💬 ¿Por qué lo rechazas? (Claude lo leerá)', signal);
      answer = why === null ? { kind: 'reject' } : { kind: 'reject', explanation: why };
    } else {
      answer = { kind: 'reject' };
    }
    this.deps.audit.write('approval_result', { id, toolName: req.toolName, answer });
    return answer;
  }

  private waitFreeText(prompt: string, signal?: AbortSignal, secret = false): Promise<string | null> {
    const run = this.textLock.then(async () => {
      if (signal?.aborted) return null;
      const id = `t:${this.pending.newId()}`;
      const waiting = this.pending.wait<string>(id, secret ? 'código' : 'texto libre', this.timeoutMs(), signal);
      this.freeTextId = id;
      this.freeTextSecret = secret;
      await this.outbox.now(prompt);
      const r = await waiting;
      if (this.freeTextId === id) this.freeTextId = null;
      return r.ok ? r.value : null;
    });
    this.textLock = run.catch(() => undefined);
    return run;
  }

  /** Pide el código TOTP. Tras varios fallos seguidos pone el candado. */
  private async askCode(purpose: string, signal?: AbortSignal): Promise<boolean> {
    let prompt = `🔑 Código de tu app autenticadora para ${purpose} (o "no" para cancelar):`;
    for (;;) {
      const text = await this.waitFreeText(prompt, signal, true);
      if (text === null || /^no$/i.test(text.trim())) return false;
      const totp = this.deps.store.getTotp();
      if (!totp) return false;
      const counter = verifyTotp(totp.secret, text.replace(/\s/g, ''), totp.lastCounter);
      if (counter !== null) {
        this.deps.store.setTotp(totp.secret, counter);
        this.codeFailures = 0;
        this.lastCodeAt = Date.now();
        this.deps.audit.write('security', { event: 'totp_ok', purpose });
        return true;
      }
      this.codeFailures++;
      this.deps.audit.write('security', { event: 'totp_failed', purpose, failures: this.codeFailures });
      if (this.codeFailures >= MAX_CODE_FAILURES) {
        await this.panic('demasiados códigos incorrectos');
        return false;
      }
      prompt = `❌ Código incorrecto o ya usado (${this.codeFailures}/${MAX_CODE_FAILURES}; al llegar al tope me bloqueo). Escribe otro o "no":`;
    }
  }

  // -------------------------------------------------------------------------
  // Checkpoints, verificación y nivel absoluto
  // -------------------------------------------------------------------------

  /** Lanza una tarea larga sin frenar la recepción de mensajes. */
  private detach(task: Promise<void>): void {
    task.catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      this.deps.audit.write('error', { where: 'tarea', message });
      void this.outbox.now(`⚠️ ${message}`);
    });
  }

  private childEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env, OMNICLAUDE: '1' };
    for (const k of STRIP_ENV) env[k] = undefined;
    return env;
  }

  /** Entorno para el git del bot: sin secretos y sin la marca que bloquea el push a la base. */
  private gitEnv(): NodeJS.ProcessEnv {
    return { ...this.childEnv(), OMNICLAUDE: undefined };
  }

  private promptContext(): string {
    const lines = [`Nivel de control actual: ${this.level}.`];
    const p = this.projectDef;
    if (p) {
      const pattern = p.workBranch.replaceAll('{fecha}', 'AAAA-MM-DD').replaceAll('{tarea}', 'tarea-corta');
      lines.push(`Ramas protegidas: ${[p.baseBranch, ...p.protectedBranches].join(', ')}. Si estás en una, crea antes una rama de trabajo "${pattern}" desde origin/${p.baseBranch}. Si ya estás en una rama de trabajo, sigue en ella.`);
    }
    const { guidelines } = this.deps.config;
    if (guidelines.length > 0) lines.push('Reglas del dueño, obligatorias:', ...guidelines.map((g) => `- ${g}`));
    if (this.level === 'absoluto') {
      lines.push(
        'Trabajas con mucha autonomía: antes de cada acción relevante (dependencias, borrados, push, scripts) escribe en una o dos líneas sus pros, contras, riesgo y cómo se vuelve atrás.',
        'El bot crea checkpoints y corre la verificación del proyecto al terminar tu turno; si falla dos veces, devuelve los archivos al inicio del turno.',
      );
    }
    lines.push(...this.notes);
    this.notes = [];
    return lines.join('\n');
  }

  private async beforeEffect(toolName: string, input: Record<string, unknown>, decision: Decision): Promise<string | null> {
    const problems: string[] = [];
    const file = typeof input['file_path'] === 'string' ? input['file_path'] : null;
    // Leer no cambia nada: la copia previa solo hace falta al escribir.
    if (file && this.project && toolName !== 'Read') {
      const abs = resolvePath(file, this.project);
      if (!isInside(abs, this.project)) {
        try {
          const copy = await backupFile(abs, join(this.deps.store.dir, 'backups'));
          if (copy) {
            this.deps.audit.write('checkpoint', { event: 'backup', file: abs, copy });
            this.outbox.text(`💾 Copia previa de ${abs}\nen ${copy}`);
          }
        } catch (err) {
          problems.push(errorText(err));
        }
      }
    }
    const risk = assess(decision);
    const what = truncate(this.deps.redactor.redact(describeInput(toolName, input)).replace(/\s+/g, ' '), 90);
    let checkpointId: string | null = null;
    if (!this.turnGuard) problems.push('la carpeta no es la raíz de un repo git');
    else {
      try {
        checkpointId = (await this.turnGuard.beforeEffect(what, risk !== null)).id;
      } catch (err) {
        problems.push(errorText(err));
      }
    }
    if (risk) this.deps.audit.write('risk', { toolName, what, ...risk, checkpointId });
    if (risk && decision.kind === 'allow' && this.level === 'absoluto' && problems.length === 0) {
      this.outbox.text(`⚖️ ${what}\nRiesgo ${risk.risk}: ${risk.impact}\nCómo se nota: ${risk.signal}\nVuelta atrás: ${risk.undo}`);
    }
    return problems.length > 0 ? problems.join('; ') : null;
  }

  /** Revisa lo que hizo Claude en el turno (solo en absoluto). */
  private async reviewTurn(): Promise<void> {
    const guard = this.turnGuard;
    const session = this.session;
    if (!guard || !session || !this.idle()) return;
    if (this.level !== 'absoluto') {
      guard.reset();
      return;
    }
    if (!guard.turnStart) return;
    await this.exclusive(async (signal) => {
      if (guard.baseline.length > 0) this.outbox.text(`🔎 Verificando: ${guard.baseline.join(', ')}…`);
      const out = await guard.finish(signal);
      if (this.session !== session) return;
      this.deps.audit.write('checkpoint', { event: 'review', outcome: out.kind });
      const names = 'failed' in out ? out.failed.map((r) => r.script).join(', ') : '';
      switch (out.kind) {
        case 'unchanged':
        case 'cancelled':
          return;
        case 'unverified':
          await this.outbox.now('⚠️ Hubo cambios sin verificación automática (ningún script estaba en verde al activar absoluto). /rollback si algo no te gusta.');
          return;
        case 'ok':
          await this.outbox.now(`✅ Verificación en verde: ${out.results.map((r) => r.script).join(', ')}.`);
          return;
        case 'retry': {
          const tail = this.deps.redactor.redact(failTail(out.failed));
          await this.outbox.now(`❌ Falló ${names}. Le pido a Claude que lo corrija; si vuelve a fallar, restauro.\n\n${tail}`);
          session.send(`La verificación automática falló tras tus cambios. Corrígelo sin desactivar ni debilitar los tests. Si no puedes, explica por qué.\n\n${tail}`);
          return;
        }
        case 'branchChanged':
          await this.outbox.now(`❌ Sigue fallando ${names}. No restauré solo porque cambió la rama. Si quieres volver: /rollback → ${this.when(out.target.createdAt)}`);
          return;
        case 'rolledBack':
          this.notes.push(`La verificación falló dos veces: el bot devolvió los archivos al inicio del turno (${out.changes.length} archivos). Los commits siguen en la rama.`);
          await this.outbox.now(
            `↩️ Volvió a fallar ${names}: devolví ${out.changes.length} archivo(s) al inicio del turno.\nLos commits no se tocaron. Para recuperar lo que había: /rollback → ${this.when(out.before.createdAt)}\n\n${failTail(out.failed)}`,
          );
          return;
      }
    });
  }

  /** Corre algo que no debe mezclarse con Claude trabajando; al final suelta los mensajes guardados. */
  private async exclusive<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const ac = new AbortController();
    const session = this.session;
    this.working = ac;
    try {
      return await fn(ac.signal);
    } finally {
      if (this.working === ac) this.working = null;
      if (this.held.length > 0 && !this.paused && session && this.session === session && !session.isClosed) {
        const text = this.held.join('\n\n');
        this.held = [];
        session.send(text);
      }
    }
  }

  private idle(): boolean {
    return !this.working && !(this.session?.busy ?? false) && (this.session?.runningAgents ?? 0) === 0;
  }

  private when(d: Date): string {
    return d.toLocaleString('es-PE', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }

  private absoluteBlocker(): string | null {
    if (!this.session || !this.project) return 'Primero /conectar.';
    if (!this.turnGuard) return 'Absoluto necesita que la carpeta sea la raíz de un repo git (para los checkpoints).';
    if (!this.deps.store.getTotp()) return '🔒 Falta configurar el código. En la laptop: pnpm totp';
    if (!this.idle()) return 'Claude está trabajando. Espera a que termine (o /pausa) y repite.';
    return null;
  }

  private async activateAbsolute(): Promise<void> {
    const { config, audit } = this.deps;
    const blocker = this.absoluteBlocker();
    const session = this.session;
    const guard = this.turnGuard;
    const dir = this.project;
    if (blocker !== null || !session || !guard || !dir) {
      await this.outbox.now(blocker ?? 'No disponible.');
      return;
    }
    if (!(await this.askCode(`activar "absoluto" en ${dir}`))) {
      await this.outbox.now('Absoluto no se activó.');
      return;
    }
    if (this.session !== session || !this.idle()) {
      await this.outbox.now('La sesión cambió o Claude está trabajando. Repite /nivel absoluto.');
      return;
    }
    await this.exclusive(async (signal) => {
      const scripts = availableChecks(dir, this.projectDef?.checks ?? config.ABSOLUTE_CHECKS);
      let red: CheckResult[] = [];
      guard.reset();
      guard.baseline = [];
      if (scripts.length > 0) {
        await this.outbox.now(`🔎 Compruebo el punto de partida: ${scripts.join(', ')}…`);
        const results = await runChecks(dir, scripts, this.childEnv(), config.CHECK_TIMEOUT_MIN * 60_000, signal);
        guard.baseline = results.filter((r) => r.ok).map((r) => r.script);
        red = results.filter((r) => !r.ok);
      }
      if (signal.aborted || this.session !== session || session.isClosed) return;
      this.level = 'absoluto';
      session.setLevel('absoluto');
      this.absoluteUntil = new Date(Date.now() + config.ABSOLUTE_MAX_MIN * 60_000);
      this.absoluteTimer = setTimeout(() => {
        this.expireAbsolute();
      }, config.ABSOLUTE_MAX_MIN * 60_000);
      audit.write('security', { event: 'absolute_on', dir, baseline: guard.baseline });
      const lines = [`🚀 Nivel absoluto por ${config.ABSOLUTE_MAX_MIN} min en ${dir}.`];
      lines.push(guard.baseline.length > 0 ? `Verifico tras cada turno: ${guard.baseline.join(', ')}.` : '⚠️ Sin scripts en verde: habrá checkpoints, pero no verificación automática.');
      if (red.length > 0) lines.push(`Ya fallaban y no los tomo en cuenta: ${red.map((r) => r.script).join(', ')}.`);
      await this.outbox.now(lines.join('\n'));
    });
  }

  private expireAbsolute(): void {
    this.leaveAbsolute();
    void this.outbox.now('⏱️ Terminó el tiempo de absoluto: volví a intermedio.');
  }

  /** /merge: verifica la rama, muestra qué entra, pide el código e integra en la base. */
  private async mergeFlow(): Promise<void> {
    const { project: dir, projectDef: def, session } = this;
    if (!dir || !def || !session) {
      await this.outbox.now('Primero /conectar.');
      return;
    }
    if (!def.allowMerge) {
      await this.outbox.now(`🔒 /merge está apagado en ${def.name}. Alternativa: pídele a Claude un pull request y haz el merge en la app de GitHub.\nPara activarlo, en la laptop: "allowMerge": true en .omniclaude/reglas.json y omni restart.`);
      return;
    }
    if (!this.deps.store.getTotp()) {
      await this.outbox.now('🔒 /merge necesita el código. En la laptop: omni totp');
      return;
    }
    if (!this.idle()) {
      await this.outbox.now('Claude está trabajando. Espera a que termine (o /pausa) y repite /merge.');
      return;
    }
    const env = this.gitEnv();
    const ready = await this.exclusive(async (signal) => {
      const plan = await planMerge(dir, def, env);
      const scripts = availableChecks(dir, def.checks);
      if (!scripts.some((s) => /test/i.test(s))) throw new MergeError('El proyecto no tiene un script de tests que verificar: no hago el merge.');
      await this.outbox.now(`🔎 Verifico ${plan.branch} antes del merge: ${scripts.join(', ')}…`);
      const results = await runChecks(dir, scripts, this.childEnv(), this.deps.config.CHECK_TIMEOUT_MIN * 60_000, signal);
      if (signal.aborted) throw new MergeError('Merge cancelado.');
      const failed = results.filter((r) => !r.ok);
      if (failed.length > 0) throw new MergeError(`No hice el merge: falló ${failed.map((r) => r.script).join(', ')}.\n\n${failTail(failed)}`);
      await assertUnchanged(dir, plan, env);
      return { plan, scripts };
    });
    const { plan, scripts } = ready;
    const lines = [
      `🔀 ${plan.branch} → ${plan.base} en ${def.name}`,
      `✅ En verde: ${scripts.join(', ')}`,
      `Commits (${plan.commits.length}):\n${shorten(plan.commits, 15)}`,
      `Archivos (${plan.files.length}):\n${shorten(plan.files, 20)}`,
    ];
    if (plan.delicate.length > 0) lines.push(`⚠️ Cambia configuración de tests, build o CI. Revísalo antes de confirmar:\n${shorten(plan.delicate, 10)}`);
    await this.outbox.now(lines.join('\n\n'));
    if (!(await this.askCode(`hacer el merge a ${plan.base}`))) {
      await this.outbox.now('No hice el merge.');
      return;
    }
    if (this.session !== session || !this.idle()) throw new MergeError('La sesión cambió o Claude está trabajando. Repite /merge.');
    const sha = await this.exclusive(() => executeMerge(dir, plan, env));
    this.deps.audit.write('security', { event: 'merge', project: def.name, branch: plan.branch, base: plan.base, before: plan.baseSha, sha });
    await this.outbox.now(`✅ Merge hecho y subido: ${plan.base} está en ${sha.slice(0, 8)} (antes ${plan.baseSha.slice(0, 8)}).\nPara deshacerlo sin reescribir historia: git revert -m 1 ${sha.slice(0, 8)}`);
  }

  /** Vuelve a intermedio si estaba en absoluto. */
  private leaveAbsolute(): void {
    if (this.absoluteTimer) clearTimeout(this.absoluteTimer);
    this.absoluteTimer = null;
    this.absoluteUntil = null;
    if (this.level !== 'absoluto') return;
    this.level = 'intermedio';
    this.session?.setLevel('intermedio');
    this.deps.audit.write('security', { event: 'absolute_off' });
  }

  private async cmdRollback(): Promise<void> {
    const list = this.turnGuard ? (await this.turnGuard.store.list()).slice(0, 8) : [];
    if (list.length === 0) {
      await this.outbox.now(this.turnGuard ? 'Este proyecto aún no tiene puntos de restauración.' : 'No hay checkpoints: conecta un proyecto con git.');
      return;
    }
    const kb = new InlineKeyboard();
    for (const c of list) kb.text(`${this.when(c.createdAt)} · ${truncate(c.label, 36)}`, `b:${c.id}`).row();
    await this.outbox.now('↩️ ¿A qué punto vuelvo? Cada uno es el estado justo antes de esa acción. Primero te muestro qué cambiaría.', kb);
  }

  private async previewRollback(id: string): Promise<void> {
    const store = this.turnGuard?.store;
    const target = await store?.get(id);
    if (!store || !target) {
      await this.outbox.now('Ese punto ya no existe en este proyecto.');
      return;
    }
    const changes = await store.preview(target);
    if (changes.length === 0) {
      await this.outbox.now('Los archivos ya están igual que en ese punto.');
      return;
    }
    const branch = this.project ? (readBranch(this.project) ?? '') : '';
    const lines = [`↩️ Volver al ${this.when(target.createdAt)} cambia ${changes.length} archivo(s):`, listChanges(changes)];
    if (branch !== target.branch) lines.push(`⚠️ Ese punto es de la rama "${target.branch}" y ahora estás en "${branch}".`);
    lines.push('Los commits no se tocan. Antes guardo el estado actual, así que se puede deshacer.');
    await this.outbox.now(lines.join('\n\n'), new InlineKeyboard().text('↩️ Volver', `y:${id}`).text('Cancelar', 'n:0'));
  }

  private async applyRollback(id: string): Promise<void> {
    if (!this.idle()) {
      await this.outbox.now('Claude está trabajando. Usa /pausa y repite /rollback.');
      return;
    }
    await this.exclusive(async () => {
      const guard = this.turnGuard;
      const target = await guard?.store.get(id);
      if (!guard || !target) {
        await this.outbox.now('Ese punto ya no existe en este proyecto.');
        return;
      }
      const { before, changes } = await guard.store.restore(target);
      guard.reset();
      this.notes.push(`El dueño devolvió ${changes.length} archivo(s) del proyecto a un punto anterior con /rollback: vuelve a leerlos antes de editar.`);
      this.deps.audit.write('checkpoint', { event: 'rollback', target: id, before: before.id, files: changes.length });
      await this.outbox.now(`✅ Listo: ${changes.length} archivo(s) restaurados. Para deshacerlo: /rollback → ${this.when(before.createdAt)}`);
    });
  }

  private async askQuestions(questions: Question[], signal: AbortSignal): Promise<Record<string, string> | null> {
    const answers: Record<string, string> = {};
    for (const q of questions) {
      const id = this.pending.newId();
      const lines = [
        `❓ ${q.header ? `[${q.header}] ` : ''}${q.question}`,
        '',
        ...q.options.map((o, i) => `${i + 1}. ${o.label}${o.description ? ` — ${o.description}` : ''}`),
      ];
      if (q.multiSelect) lines.push('', 'Marca las que quieras y pulsa Enviar.');
      const selected = new Set<number>();
      const keyboard = (): InlineKeyboard => {
        const kb = new InlineKeyboard();
        q.options.forEach((o, i) => {
          kb.text(`${q.multiSelect ? (selected.has(i) ? '✅ ' : '⬜ ') : ''}${truncate(o.label, 40)}`, q.multiSelect ? `q:${id}:t${i}` : `q:${id}:${i}`).row();
        });
        kb.text('✏️ Otro (texto)', `q:${id}:o`);
        if (q.multiSelect) kb.text('📨 Enviar', `q:${id}:s`);
        return kb;
      };
      this.deps.audit.write('question', { id, question: q.question, options: q.options.map((o) => o.label) });
      const messageId = await this.outbox.now(lines.join('\n'), keyboard());

      for (;;) {
        const r = await this.pending.wait<string>(`q:${id}`, `pregunta: ${truncate(q.question, 40)}`, this.timeoutMs(), signal);
        if (!r.ok) {
          if (r.reason === 'timeout') await this.outbox.now('⌛ La pregunta expiró sin respuesta.');
          return null;
        }
        const val = r.value;
        if (val.startsWith('t')) {
          const i = Number(val.slice(1));
          if (selected.has(i)) selected.delete(i);
          else selected.add(i);
          if (messageId !== null && this.owner !== null) {
            await this.bot.api.editMessageReplyMarkup(this.owner, messageId, { reply_markup: keyboard() }).catch(() => undefined);
          }
          continue;
        }
        if (val === 'o') {
          const text = await this.waitFreeText('✏️ Escribe tu respuesta:', signal);
          if (text === null) return null;
          answers[q.question] = text;
        } else if (val === 's') {
          answers[q.question] = [...selected].sort((x, y) => x - y).map((i) => q.options[i]?.label ?? '').join(', ');
        } else {
          answers[q.question] = q.options[Number(val)]?.label ?? val;
        }
        break;
      }
    }
    this.deps.audit.write('question', { answers });
    return answers;
  }

  // -------------------------------------------------------------------------
  // Comandos
  // -------------------------------------------------------------------------

  private async cmdStatus(): Promise<void> {
    const s = this.session;
    const lines = [
      `📊 Estado`,
      `Proyecto: ${this.project ?? '—'}`,
      `Nivel: ${this.level}${this.absoluteUntil ? ` (${Math.max(0, -minutesSince(this.absoluteUntil))} min más)` : ''}${this.paused ? ' · ⏸️ en pausa' : ''}`,
    ];
    if (s) {
      lines.push(
        `Sesión: ${s.sessionId?.slice(0, 8) ?? '(arrancando)'} · ${s.busy ? 'trabajando' : 'esperando'}`,
        `Modelo: ${s.model ?? 'por defecto'} · Rama: ${this.project ? readBranch(this.project) ?? '—' : '—'}`,
        `Abierta hace ${minutesSince(s.startedAt)} min · última actividad hace ${minutesSince(s.lastActivity)} min`,
        `Costo estimado (no se cobra con suscripción): $${s.costUsd.toFixed(2)}`,
      );
    }
    const contact = this.lastContact ? `hace ${Math.round((Date.now() - this.lastContact.getTime()) / 1000)} s` : 'sin datos';
    lines.push(`Bot: encendido hace ${minutesSince(this.bootedAt)} min · Telegram: ${contact}`);
    if (this.working) lines.push('🔎 Verificando o restaurando el proyecto');
    lines.push(AWAKE_TEXT[this.deps.awake.state]);
    const pend = this.pending.list();
    lines.push(pend.length ? `Pendientes: ${pend.map((p) => `${p.label} (${p.ageSec}s)`).join(', ')}` : 'Pendientes: ninguno');
    lines.push(this.usageLine());
    await this.outbox.now(lines.join('\n'));
  }

  private usageLine(): string {
    const r = this.lastRateLimit;
    if (!r) return 'Uso del plan: aún sin datos (llegan con el primer mensaje a Claude).';
    const w = (r as RateInfoWithWindows).unifiedWindows;
    const parts = w
      ? Object.entries(w).map(([k, x]) => `${k === 'five_hour' ? '5 h' : k === 'seven_day' ? 'semana' : k}: ${pct(x.utilization)}`)
      : [`${r.rateLimitType ?? '?'}: ${pct(r.utilization)}`];
    return `Uso del plan: ${parts.join(' · ')}${r.isUsingOverage ? ' · ⚠️ usando extra' : ''}`;
  }

  private async cmdLevel(arg: string): Promise<void> {
    const wanted = arg.toLowerCase().replace('á', 'a');
    if (!wanted) {
      await this.outbox.now(`Nivel actual: ${this.level}. Opciones: ${LEVELS.join(', ')}.`);
      return;
    }
    if (!LEVELS.includes(wanted as Level)) {
      await this.outbox.now(`Nivel desconocido. Opciones: ${LEVELS.join(', ')}.`);
      return;
    }
    if (wanted === 'absoluto') {
      // Espera un código: no puede frenar la recepción de mensajes.
      if (this.level === 'absoluto') await this.outbox.now('Ya estás en absoluto.');
      else this.detach(this.activateAbsolute());
      return;
    }
    this.leaveAbsolute();
    this.level = wanted as Level;
    this.session?.setLevel(this.level);
    this.deps.audit.write('command', { cmd: 'nivel', level: this.level });
    await this.outbox.now(`🎚️ Nivel: ${this.level}. Aplica desde la siguiente acción.`);
  }

  private async cmdUsage(): Promise<void> {
    await this.outbox.now(`📈 ${this.usageLine()}${this.session ? `\nSesión: $${this.session.costUsd.toFixed(2)} estimado (no se cobra).` : ''}`);
    if (this.session && !this.session.isClosed) {
      this.quietTurn = true;
      this.session.send('/usage');
    }
  }

  private async cmdModel(arg: string): Promise<void> {
    if (!this.session) { await this.outbox.now('Primero /conectar.'); return; }
    if (!MODEL_RE.test(arg)) { await this.outbox.now('Uso: /model opus | sonnet | haiku | fable'); return; }
    await this.session.setModel(arg.toLowerCase());
    this.deps.audit.write('command', { cmd: 'model', model: arg });
    await this.outbox.now(`🧠 Modelo: ${arg}`);
  }

  private async cmdEffort(arg: string): Promise<void> {
    const e = arg.toLowerCase();
    if (!(EFFORTS as readonly string[]).includes(e)) { await this.outbox.now(`Uso: /effort ${EFFORTS.join(' | ')}`); return; }
    await this.passthrough(`/effort ${e}`);
  }

  private async passthrough(cmd: string): Promise<void> {
    if (!this.session) { await this.outbox.now('Primero /conectar.'); return; }
    this.deps.audit.write('command', { cmd });
    this.quietTurn = true;
    this.session.send(cmd);
  }

  private async cmdResume(): Promise<void> {
    if (!this.project) { await this.outbox.now('Primero /conectar para elegir el proyecto.'); return; }
    const sessions = await listSessions({ dir: this.project, limit: 8 });
    if (sessions.length === 0) { await this.outbox.now('No hay sesiones anteriores en este proyecto.'); return; }
    this.resumeListing = sessions.map((s) => s.sessionId);
    const kb = new InlineKeyboard();
    sessions.forEach((s, i) => {
      const when = new Date(s.lastModified).toLocaleString('es-PE', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
      kb.text(`${when} · ${truncate(s.customTitle ?? s.summary, 38)}`, `r:${i}`).row();
    });
    await this.outbox.now('🕘 ¿Qué sesión retomo? (no la tengas abierta en la laptop a la vez)', kb);
  }

  private async cmdPause(): Promise<void> {
    if (!this.session) { await this.outbox.now('No hay sesión activa.'); return; }
    this.paused = true;
    await this.session.interrupt();
    await this.outbox.now('⏸️ Pausado. Guardo tus mensajes hasta /seguir.');
  }

  private async cmdResumeWork(): Promise<void> {
    if (!this.session) { await this.outbox.now('No hay sesión activa.'); return; }
    this.paused = false;
    this.limitUntil = null;
    this.resumeToken = null;
    this.saving = null;
    this.cutting = false;
    this.costNoticed = false;
    if (this.lastCost >= this.costStop) this.costStop = this.lastCost + this.deps.config.MAX_SESSION_USD;
    const text = this.held.length ? this.held.join('\n\n') : 'Continúa donde te quedaste.';
    this.held = [];
    this.session.send(text);
    await this.outbox.now('▶️ Reanudado.');
  }

  private async cmdStop(): Promise<void> {
    if (!this.session) { await this.outbox.now('No hay sesión activa.'); return; }
    this.deps.audit.write('command', { cmd: 'stop' });
    this.pending.cancelAll();
    await this.session.close('/stop');
  }

  private async cmdRestart(): Promise<void> {
    this.deps.audit.write('command', { cmd: 'reiniciar' });
    await this.outbox.now('🔄 Reiniciando. Vuelvo en unos segundos (hasta 5 min si me abriste a mano con pnpm start).');
    this.deps.onShutdown(RESTART_CODE);
    await this.stop('reinicio');
  }

  private async cmdRelease(): Promise<void> {
    if (!this.session) { await this.outbox.now('No hay sesión activa.'); return; }
    await this.session.close('/soltar: sigue en la laptop');
  }

  private async cmdVscode(): Promise<void> {
    const dir = this.project;
    if (!dir) { await this.outbox.now('Primero /conectar.'); return; }
    if (!/^[A-Za-z]:\\[\p{L}\w\\ .-]+$/u.test(dir)) { await this.outbox.now('Ruta con caracteres no admitidos para abrir VS Code.'); return; }
    execFile('cmd.exe', ['/c', 'code', dir], { windowsHide: true }, (err) => {
      void this.outbox.now(err ? `No pude abrir VS Code: ${err.message}` : `🖥️ VS Code abierto en ${dir}`);
    });
  }

  private async cmdLog(): Promise<void> {
    const lines = this.deps.audit.tail(15).map((l) => {
      try {
        const j = JSON.parse(l) as Record<string, unknown>;
        const ts = typeof j['ts'] === 'string' ? j['ts'].slice(11, 19) : '';
        const kind = String(j["kind"]);
        delete j["ts"];
        delete j["kind"];
        return `${ts} ${kind} ${truncate(JSON.stringify(j), 160)}`;
      } catch {
        return truncate(l, 160);
      }
    });
    await this.outbox.now(lines.length ? `🧾 Log de hoy:\n${lines.join('\n')}` : 'El log de hoy está vacío.');
  }

  /** Freno de emergencia: candado en disco, cierra todo y apaga el proceso. */
  private async panic(reason: string): Promise<void> {
    this.deps.store.setLock(reason);
    this.deps.audit.write('security', { event: 'panic', reason });
    console.error(`🚨 PÁNICO: ${reason}. Bot bloqueado; desbloquea en la laptop con "pnpm unlock".`);
    // Sin red no se espera el aviso: apagar es lo primero.
    const notice = this.outbox.now(`🚨 Bot apagado y bloqueado (${reason}).\nSolo se desbloquea en la laptop con: omni unlock`).catch(() => null);
    await Promise.race([notice, new Promise((r) => setTimeout(r, 5_000))]);
    this.deps.onShutdown(2);
    await this.stop('pánico').catch(() => undefined);
    this.deps.store.setSession(null); // tras un pánico no se reabre nada
  }
}

function describeInput(toolName: string, input: Record<string, unknown>): string {
  const s = (k: string): string | null => (typeof input[k] === 'string' ? input[k] : null);
  if (toolName === 'Bash' || toolName === 'PowerShell') return `$ ${s('command') ?? '?'}`;
  if (toolName === 'Write') return `📄 ${s('file_path') ?? '?'}\n${truncate(s('content') ?? '', 700)}`;
  if (toolName === 'Edit') return `✏️ ${s('file_path') ?? '?'}\n- ${truncate(s('old_string') ?? '', 350)}\n+ ${truncate(s('new_string') ?? '', 350)}`;
  return truncate(JSON.stringify(input, null, 2), 1500);
}

type RateInfoWithWindows = SDKRateLimitInfo & { unifiedWindows?: Record<string, { utilization?: number; resetsAt?: number }> };

/** Utilización de la ventana que disparó el evento (viene en unifiedWindows). */
function windowUtil(info: SDKRateLimitInfo): number | undefined {
  const w = (info as RateInfoWithWindows).unifiedWindows;
  return info.utilization ?? (info.rateLimitType ? w?.[info.rateLimitType]?.utilization : undefined);
}

/** ¿Se escribió algún .md en la carpeta desde ese momento? */
function modifiedSince(dir: string, since: number): boolean {
  if (!existsSync(dir)) return false;
  return readdirSync(dir).some((n) => n.endsWith('.md') && statSync(join(dir, n)).mtimeMs >= since - 1000);
}

/** Nombre legible del límite del plan. */
function limitName(type: string | undefined): string {
  if (type === 'five_hour') return 'ventana de 5 horas';
  if (type?.startsWith('seven_day')) return 'semanal';
  return type ?? 'del plan';
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Salida final de los scripts que fallaron. */
function failTail(failed: CheckResult[]): string {
  return failed.map((r) => `── ${r.script}\n${r.tail.slice(-900)}`).join('\n\n');
}

function shorten(items: string[], max: number): string {
  const shown = items.slice(0, max).map((x) => `• ${truncate(x, 120)}`);
  return items.length > max ? `${shown.join('\n')}\n… y ${items.length - max} más` : shown.join('\n');
}

function listChanges(changes: Change[]): string {
  const shown = changes.slice(0, 15).map((c) => `${c.action === 'delete' ? '🗑️ borra' : '♻️ restaura'} ${c.path}`);
  return changes.length > 15 ? `${shown.join('\n')}\n… y ${changes.length - 15} más` : shown.join('\n');
}

function pct(u: number | undefined): string {
  if (u === undefined) return '?';
  return `${Math.round((u <= 1 ? u * 100 : u))} %`;
}

function minutesSince(d: Date): number {
  return Math.round((Date.now() - d.getTime()) / 60_000);
}

/** Cantidad de archivos con cambios sin commit (0 si no es repo). */
function gitDirtyCount(dir: string): number {
  try {
    const out = execFileSync('git', ['-C', dir, 'status', '--porcelain'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
    return out.split('\n').filter(Boolean).length;
  } catch {
    return 0;
  }
}
