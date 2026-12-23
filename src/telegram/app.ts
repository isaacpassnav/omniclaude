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
import type { StateStore } from '../state/store.js';
import { PendingRegistry } from '../bridge/pending.js';
import { ENABLED_LEVELS, LEVELS, type Level } from '../policy/types.js';
import { isInside } from '../policy/paths.js';
import {
  ClaudeSession,
  readBranch,
  type PermissionAnswer,
  type PermissionRequest,
  type Question,
} from '../claude/session.js';
import { detectNumberedOptions, truncate } from './format.js';
import { Outbox } from './outbox.js';

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
const MODEL_RE = /^(opus|sonnet|haiku|fable|claude-[a-z0-9.-]+)(\[1m\])?$/i;
const COMMANDS: [string, string][] = [
  ['conectar', 'Elegir proyecto y abrir sesión'],
  ['nueva', '<proyecto> <tarea> — conectar y mandar tarea'],
  ['estado', 'Sesión, nivel, pendientes y uso'],
  ['nivel', 'basico | intermedio'],
  ['usage', 'Uso del plan y de la sesión'],
  ['model', 'opus | sonnet | haiku | fable'],
  ['effort', 'low | medium | high | xhigh | max'],
  ['resume', 'Retomar una sesión anterior'],
  ['clear', 'Conversación nueva (misma sesión)'],
  ['compact', 'Resumir la conversación'],
  ['pausa', 'Pausar y retener mis mensajes'],
  ['seguir', 'Reanudar'],
  ['stop', 'Cortar y cerrar la sesión'],
  ['soltar', 'Cerrar aquí y seguir en la laptop'],
  ['vscode', 'Abrir el proyecto en VS Code'],
  ['log', 'Últimas líneas del log'],
  ['panico', 'Apagar todo y bloquear el bot'],
  ['ayuda', 'Lista de comandos'],
];

/** Dependencias del bot. */
export interface BotDeps {
  config: AppConfig;
  store: StateStore;
  audit: AuditLog;
  redactor: Redactor;
  /** Se llama al apagar por /panico. */
  onShutdown: (code: number) => void;
}

/** Bot de Telegram + orquestación de la sesión de Claude. */
export class OmniBot {
  private readonly bot: Bot;
  private readonly outbox: Outbox;
  private readonly pending = new PendingRegistry();
  private readonly guard: RateGuard;
  private owner: number | null;
  private readonly pairingCode = String(randomInt(100000, 1000000));
  private session: ClaudeSession | null = null;
  private project: string | null = null;
  private level: Level;
  private paused = false;
  private held: string[] = [];
  private freeTextId: string | null = null;
  private lastRateLimit: SDKRateLimitInfo | null = null;
  private warnedWindows = new Set<string>();
  private projectListing: string[] = [];
  private resumeListing: string[] = [];
  private lastOptions: string[] = [];
  private sessionTimer: NodeJS.Timeout | null = null;
  private lastForeignNotice = 0;
  /** El último envío fue un /comando de Claude Code: su fin de turno no se anuncia. */
  private quietTurn = false;

  constructor(private readonly deps: BotDeps) {
    const { config } = deps;
    this.bot = new Bot(config.TELEGRAM_TOKEN);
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
    await this.bot.start({
      drop_pending_updates: true,
      onStart: (me) => {
        console.log(`omniclaude escuchando como @${me.username} (raíz: ${this.deps.config.WORKDEV_ROOT}).`);
        if (this.owner !== null) void this.outbox.now('🟢 omniclaude encendido. /conectar para empezar.');
      },
    });
  }

  /** Detiene el bot y cierra la sesión. */
  async stop(reason: string): Promise<void> {
    this.pending.cancelAll();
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
      await next();
    });

    bot.command('ayuda', (ctx) => ctx.reply(COMMANDS.map(([c, d]) => `/${c} — ${d}`).join('\n')));
    bot.command('conectar', (ctx) => this.cmdConnect(ctx.match.trim()));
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
    bot.command('rollback', () => this.outbox.now('↩️ /rollback llega en la etapa 2 (checkpoints).'));
    bot.command('panico', () => this.panic('/panico desde Telegram'));

    bot.on('callback_query:data', (ctx) => this.onCallback(ctx));
    bot.on('message:text', (ctx) => this.onText(ctx.message.text));
    bot.on('message', (ctx) => ctx.reply('Por ahora solo entiendo texto.'));

    bot.catch((err) => {
      console.error('Error en el bot:', err.message);
      this.deps.audit.write('error', { where: 'bot', message: err.message });
    });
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

  private async onText(text: string): Promise<void> {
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
        await this.connect(dir);
      }
    } else if (kind === 'r') {
      const id = this.resumeListing[Number(a)];
      if (id && this.project) {
        accepted = true;
        await this.openSession(this.project, id);
      }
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

  private listProjects(): string[] {
    const root = this.deps.config.WORKDEV_ROOT;
    return readdirSync(root)
      .filter((n) => !n.startsWith('.') && statSync(join(root, n)).isDirectory())
      .sort((x, y) => x.localeCompare(y))
      .slice(0, 40);
  }

  private async cmdConnect(name: string): Promise<void> {
    const projects = this.listProjects();
    if (name) {
      const match = projects.find((p) => p.toLowerCase() === name.toLowerCase());
      if (!match) {
        await this.outbox.now(`No encontré "${name}" en ${this.deps.config.WORKDEV_ROOT}.`);
        return;
      }
      await this.connect(join(this.deps.config.WORKDEV_ROOT, match));
      return;
    }
    this.projectListing = projects.map((p) => join(this.deps.config.WORKDEV_ROOT, p));
    const kb = new InlineKeyboard();
    projects.forEach((p, i) => {
      kb.text(p, `c:${i}`);
      if (i % 2 === 1) kb.row();
    });
    await this.outbox.now('📂 ¿Qué proyecto abro?', kb);
  }

  private async cmdNew(args: string): Promise<void> {
    const [name = '', ...task] = args.split(/\s+/);
    if (!name || task.length === 0) {
      await this.outbox.now('Uso: /nueva <proyecto> <tarea>');
      return;
    }
    await this.cmdConnect(name);
    if (this.session && this.project?.toLowerCase().endsWith(name.toLowerCase())) await this.onText(task.join(' '));
  }

  private async connect(dir: string): Promise<void> {
    const root = this.deps.config.WORKDEV_ROOT;
    if (!isInside(dir, root) || !existsSync(dir)) {
      await this.outbox.now('Esa carpeta no está dentro de la raíz permitida.');
      return;
    }
    await this.openSession(dir);
  }

  private async openSession(dir: string, resumeId?: string): Promise<void> {
    if (this.session) {
      const prev = this.session;
      this.session = null;
      await prev.close('cambio de proyecto o sesión');
    }
    this.pending.cancelAll();
    this.project = dir;
    this.paused = false;
    this.held = [];
    this.loadProjectSecrets(dir);

    const { config } = this.deps;
    const session = new ClaudeSession(
      {
        projectRoot: dir,
        level: this.level,
        baseBranch: config.BASE_BRANCH,
        verifyScripts: config.VERIFY_SCRIPTS,
        maxTurns: config.MAX_TURNS,
        stripEnv: ['TELEGRAM_TOKEN', 'WORKDEV_ROOT', 'DEFAULT_LEVEL', 'APPROVAL_TIMEOUT_MIN', 'ABUSE_MAX_PER_MIN', 'STATE_DIR'],
        ...(resumeId ? { resumeId } : {}),
      },
      this.sessionHooks(),
    );
    this.session = session;
    session.start();
    this.armSessionTimer(session);
    this.deps.audit.write('session', { event: 'open', dir, resumeId, level: this.level });

    const branch = readBranch(dir);
    const dirty = gitDirtyCount(dir);
    const lines = [
      `🔌 Conectado a ${dir}`,
      `Rama: ${branch ?? '(no es repo git)'} · Nivel: ${this.level}`,
      resumeId ? `Retomando sesión ${resumeId.slice(0, 8)}…` : 'Sesión nueva. Escribe tu instrucción.',
    ];
    if (branch === config.BASE_BRANCH) lines.push(`⚠️ Estás en ${config.BASE_BRANCH}: pídele a Claude que cree una rama de trabajo.`);
    if (dirty > 0) lines.push(`⚠️ Hay ${dirty} archivo(s) con cambios sin commit.`);
    await this.outbox.now(lines.join('\n'));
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

  private armSessionTimer(session: ClaudeSession): void {
    if (this.sessionTimer) clearTimeout(this.sessionTimer);
    this.sessionTimer = setTimeout(() => {
      if (this.session === session) {
        void this.outbox.now(`⏱️ La sesión llegó a ${this.deps.config.MAX_SESSION_MIN} min (tope). La cierro; /resume para retomarla.`);
        void session.close('duración máxima');
      }
    }, this.deps.config.MAX_SESSION_MIN * 60_000);
  }

  private sessionHooks(): ConstructorParameters<typeof ClaudeSession>[1] {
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
        if (quiet && !info.isError) return;
        const secs = Math.round(info.durationMs / 1000);
        await this.outbox.now(info.isError ? `⚠️ El turno terminó con error (${info.subtype}) tras ${secs} s.` : `🏁 Listo (${secs} s). Te escucho.`);
      },
      onRateLimit: async (info) => {
        this.lastRateLimit = info;
        const key = `${info.rateLimitType ?? '?'}:${info.status}`;
        if (info.status === 'allowed' || this.warnedWindows.has(key)) return;
        this.warnedWindows.add(key);
        const reset = info.resetsAt ? new Date(info.resetsAt * 1000).toLocaleTimeString('es-PE', { hour: '2-digit', minute: '2-digit' }) : '?';
        if (info.status === 'rejected') {
          this.paused = true;
          await this.outbox.now(`🛑 Llegaste al límite de uso (${info.rateLimitType ?? '?'}). Pausé la sesión; se libera a las ${reset}. /seguir después.`);
        } else {
          await this.outbox.now(`⚠️ Cerca del límite de uso (${info.rateLimitType ?? '?'}, ${pct(windowUtil(info))}). Se reinicia a las ${reset}.`);
        }
      },
      onClosed: async (reason) => {
        const s = this.session;
        if (s && s.isClosed) {
          this.session = null;
          this.pending.cancelAll();
          this.deps.audit.write('session', { event: 'closed', reason, sessionId: s.sessionId });
          const resume = s.sessionId ? `\nPara seguir en la laptop:\ncd "${s.projectRoot}"\nclaude --resume ${s.sessionId}` : '';
          await this.outbox.now(`⏹️ Sesión cerrada (${reason}).${resume}`);
        }
      },
      onPolicy: (toolName, input, decision) => {
        this.deps.audit.write('policy', { toolName, input, decision, level: this.session?.currentLevel ?? this.level });
      },
      askPermission: (req, signal) => this.askPermission(req, signal),
      askQuestions: (qs, signal) => this.askQuestions(qs, signal),
    };
  }

  // -------------------------------------------------------------------------
  // Permisos y preguntas
  // -------------------------------------------------------------------------

  private timeoutMs(): number {
    return this.deps.config.APPROVAL_TIMEOUT_MIN * 60_000;
  }

  private async askPermission(req: PermissionRequest, signal: AbortSignal): Promise<PermissionAnswer> {
    const id = this.pending.newId();
    const header = `🔐 Permiso · nivel ${req.level}${req.sensitive ? ' · ⚠️ SENSIBLE' : ''}${req.fromSubagent ? ' · (subagente)' : ''}`;
    const body = [header, `Herramienta: ${req.toolName}`, `Motivo: ${req.reason}`, '', describeInput(req.toolName, req.input), '', `Expira en ${this.deps.config.APPROVAL_TIMEOUT_MIN} min (sin respuesta = rechazo).`].join('\n');
    const kb = new InlineKeyboard().text('✅ Aprobar', `p:${id}:a`).text('❌ Rechazar', `p:${id}:r`).row().text('💬 Rechazar y explicar', `p:${id}:e`);
    this.deps.audit.write('approval_request', { id, toolName: req.toolName, input: req.input, reason: req.reason, sensitive: req.sensitive });
    await this.outbox.now(body, kb);

    const r = await this.pending.wait<string>(`p:${id}`, `permiso ${req.toolName}`, this.timeoutMs(), signal);
    let answer: PermissionAnswer;
    if (!r.ok) {
      answer = r.reason === 'timeout' ? { kind: 'expired' } : { kind: 'cancelled' };
      if (r.reason === 'timeout') await this.outbox.now(`⌛ El permiso de ${req.toolName} expiró: rechazado.`);
    } else if (r.value === 'a') {
      answer = { kind: 'approve' };
    } else if (r.value === 'e') {
      const why = await this.waitFreeText('💬 ¿Por qué lo rechazas? (Claude lo leerá)', signal);
      answer = why === null ? { kind: 'reject' } : { kind: 'reject', explanation: why };
    } else {
      answer = { kind: 'reject' };
    }
    this.deps.audit.write('approval_result', { id, toolName: req.toolName, answer });
    return answer;
  }

  private async waitFreeText(prompt: string, signal?: AbortSignal): Promise<string | null> {
    const id = `t:${this.pending.newId()}`;
    this.freeTextId = id;
    await this.outbox.now(prompt);
    const r = await this.pending.wait<string>(id, 'texto libre', this.timeoutMs(), signal);
    if (this.freeTextId === id) this.freeTextId = null;
    return r.ok ? r.value : null;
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
      `Nivel: ${this.level}${this.paused ? ' · ⏸️ en pausa' : ''}`,
    ];
    if (s) {
      lines.push(
        `Sesión: ${s.sessionId?.slice(0, 8) ?? '(arrancando)'} · ${s.busy ? 'trabajando' : 'esperando'}`,
        `Modelo: ${s.model ?? 'por defecto'} · Rama: ${this.project ? readBranch(this.project) ?? '—' : '—'}`,
        `Abierta hace ${minutesSince(s.startedAt)} min · última actividad hace ${minutesSince(s.lastActivity)} min`,
        `Costo estimado (no se cobra con suscripción): $${s.costUsd.toFixed(2)}`,
      );
    }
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
      await this.outbox.now(`Nivel actual: ${this.level}. Opciones: ${ENABLED_LEVELS.join(', ')}.`);
      return;
    }
    if (!LEVELS.includes(wanted as Level)) {
      await this.outbox.now(`Nivel desconocido. Opciones: ${ENABLED_LEVELS.join(', ')}.`);
      return;
    }
    if (!ENABLED_LEVELS.includes(wanted as Level)) {
      await this.outbox.now('🔒 "absoluto" llega en la etapa 2 (con checkpoints y código TOTP).');
      return;
    }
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

  private async cmdRelease(): Promise<void> {
    if (!this.session) { await this.outbox.now('No hay sesión activa.'); return; }
    await this.session.close('/soltar: sigue en la laptop');
  }

  private async cmdVscode(): Promise<void> {
    const dir = this.project;
    if (!dir) { await this.outbox.now('Primero /conectar.'); return; }
    if (!/^[A-Za-z]:\\[\w\\ .-]+$/.test(dir)) { await this.outbox.now('Ruta con caracteres no admitidos para abrir VS Code.'); return; }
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
    await this.outbox.now(`🚨 Bot apagado y bloqueado (${reason}).\nSolo se desbloquea en la laptop con: pnpm unlock`).catch(() => null);
    await this.stop('pánico').catch(() => undefined);
    this.deps.onShutdown(2);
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
