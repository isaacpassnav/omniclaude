/**
 * Sesión de Claude Code controlada por el bot (ADR 0001).
 * - Prompt en streaming: la sesión vive hasta que se cierre (los subagentes sobreviven).
 * - Hook PreToolUse = motor de políticas (deny duro en cualquier modo).
 * - canUseTool = puente con Telegram (permisos y AskUserQuestion).
 */
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  query,
  type CanUseTool,
  type HookCallback,
  type PermissionResult,
  type Query,
  type SDKMessage,
  type SDKRateLimitInfo,
  type SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import { evaluate } from '../policy/engine.js';
import type { Decision, ExtraRule, Level, PolicyContext } from '../policy/types.js';

/** Pedido de permiso que se muestra al dueño. */
export interface PermissionRequest {
  toolName: string;
  input: Record<string, unknown>;
  level: Level;
  reason: string;
  sensitive: boolean;
  fromSubagent: boolean;
}

/** Respuesta del dueño a un permiso. */
export type PermissionAnswer =
  | { kind: 'approve' }
  | { kind: 'reject'; explanation?: string }
  | { kind: 'expired' }
  | { kind: 'cancelled' };

/** Una pregunta de AskUserQuestion. */
export interface Question {
  question: string;
  header?: string;
  multiSelect: boolean;
  options: { label: string; description?: string }[];
}

/** Resumen de fin de turno. */
export interface TurnInfo {
  subtype: string;
  durationMs: number;
  costUsd: number;
  isError: boolean;
}

/** Lo que la sesión necesita del exterior (Telegram, auditoría). */
export interface SessionHooks {
  onText(text: string, fromSubagent: boolean): Promise<void>;
  onCommandOutput(text: string): Promise<void>;
  onProgress(text: string): Promise<void>;
  onTurnEnd(info: TurnInfo): Promise<void>;
  onRateLimit(info: SDKRateLimitInfo): Promise<void>;
  /** Claude Code quedó esperando a que se libere el límite de uso (segundos unix). */
  onUsageLimit(type: string | undefined, resetsAt: number): Promise<void>;
  onClosed(reason: string): Promise<void>;
  onPolicy(toolName: string, input: Record<string, unknown>, decision: Decision): void;
  /**
   * Se llama antes de ejecutar una acción con efecto (crea el checkpoint).
   * Devuelve null si todo bien, o el motivo por el que no hay punto de restauración.
   */
  beforeEffect(toolName: string, input: Record<string, unknown>, decision: Decision): Promise<string | null>;
  /** Contexto que se agrega a cada mensaje (nivel actual, avisos). */
  promptContext(): string;
  askPermission(req: PermissionRequest, signal: AbortSignal): Promise<PermissionAnswer>;
  /** Devuelve answers por texto de pregunta, o null si no hubo respuesta. */
  askQuestions(questions: Question[], signal: AbortSignal): Promise<Record<string, string> | null>;
}

export interface SessionOptions {
  projectRoot: string;
  level: Level;
  baseBranch: string;
  protectedBranches: readonly string[];
  extraRules: readonly ExtraRule[];
  verifyScripts: readonly string[];
  maxTurns: number;
  resumeId?: string;
  model?: string;
  /** Variables que NO deben llegar al proceso de Claude (token del bot, etc.). */
  stripEnv: readonly string[];
}

const APPEND_PROMPT = `Te controla tu dueño desde Telegram a través del bot omniclaude; no está frente a la laptop.
- Cuando ofrezcas opciones o necesites que elija, usa la herramienta AskUserQuestion en vez de listarlas en texto.
- Los permisos los decide una política local por niveles. Si una acción se rechaza, no intentes conseguir lo mismo por otro camino: explica qué necesitas y espera.
- Nunca leas ni muestres .env, tokens ni secretos.
- Sé breve en los mensajes de progreso: se leen en el celular.
- Commits de una línea "feat|fix|chore(scope): descripción en español", sin Co-Authored-By ni rastro de IA.`;

/** Carpeta de memoria de Claude Code para un proyecto (~/.claude/projects/<cwd codificado>/memory). */
export function claudeMemoryDir(projectRoot: string): string {
  return join(homedir(), '.claude', 'projects', projectRoot.replace(/[^A-Za-z0-9]/g, '-'), 'memory');
}

/** Cola asíncrona que alimenta el prompt en streaming. */
class InputQueue implements AsyncIterable<SDKUserMessage> {
  private items: SDKUserMessage[] = [];
  private waiter: ((m: SDKUserMessage | null) => void) | null = null;
  private closed = false;

  push(text: string): void {
    if (this.closed) return;
    const msg: SDKUserMessage = { type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null };
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w(msg);
    } else {
      this.items.push(msg);
    }
  }

  close(): void {
    this.closed = true;
    this.waiter?.(null);
    this.waiter = null;
  }

  async *[Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    for (;;) {
      const next = this.items.shift();
      if (next) {
        yield next;
        continue;
      }
      if (this.closed) return;
      const msg = await new Promise<SDKUserMessage | null>((resolve) => {
        this.waiter = resolve;
      });
      if (msg === null) return;
      yield msg;
    }
  }
}

/** La acción puede cambiar algo (no es solo lectura). */
function hasEffect(d: Decision): boolean {
  return d.action !== 'read' && d.action !== 'networkRead';
}

/** Lee la rama actual del repo (null si no es repo o falla). */
export function readBranch(cwd: string): string | null {
  try {
    const out = execFileSync('git', ['-C', cwd, 'branch', '--show-current'], { encoding: 'utf8', timeout: 3000, windowsHide: true });
    return out.trim() || null;
  } catch {
    return null;
  }
}

const QuestionsSchemaCheck = (input: Record<string, unknown>): Question[] | null => {
  const qs = input['questions'];
  if (!Array.isArray(qs)) return null;
  const out: Question[] = [];
  for (const q of qs as unknown[]) {
    if (typeof q !== 'object' || q === null) return null;
    const r = q as Record<string, unknown>;
    const options = Array.isArray(r['options']) ? (r['options'] as unknown[]) : [];
    if (typeof r['question'] !== 'string') return null;
    out.push({
      question: r['question'],
      ...(typeof r['header'] === 'string' ? { header: r['header'] } : {}),
      multiSelect: r['multiSelect'] === true,
      options: options.flatMap((o) => {
        if (typeof o !== 'object' || o === null) return [];
        const or = o as Record<string, unknown>;
        if (typeof or['label'] !== 'string') return [];
        return [{ label: or['label'], ...(typeof or['description'] === 'string' ? { description: or['description'] } : {}) }];
      }),
    });
  }
  return out;
};

/** Lo que el bot usa de una sesión (en los tests se reemplaza por una falsa). */
export type SessionLike = Pick<
  ClaudeSession,
  | 'sessionId' | 'busy' | 'costUsd' | 'model' | 'projectRoot' | 'currentLevel' | 'runningAgents' | 'isClosed'
  | 'refreshCost' | 'startedAt' | 'lastActivity' | 'setLevel' | 'start' | 'send' | 'interrupt' | 'setModel' | 'close'
>;

/**
 * Una sesión de Claude Code sobre un proyecto. Se arranca con {@link ClaudeSession.start}
 * y vive hasta {@link ClaudeSession.close}.
 */
export class ClaudeSession {
  private readonly queue = new InputQueue();
  private q: Query | null = null;
  private level: Level;
  private decisions = new Map<string, Decision>();
  private _sessionId: string | null;
  /** Hay una conversación guardada que se puede retomar. */
  private hasConversation: boolean;
  private _busy = false;
  private _costUsd = 0;
  private _model: string | undefined;
  private agentTasks = new Map<string, string>();
  private closedReason: string | null = null;
  readonly startedAt = new Date();
  lastActivity = new Date();

  constructor(
    private readonly opts: SessionOptions,
    private readonly hooks: SessionHooks,
  ) {
    this.level = opts.level;
    this._sessionId = opts.resumeId ?? null;
    this.hasConversation = opts.resumeId !== undefined;
    this._model = opts.model;
  }

  /** Id para retomar la conversación; null si todavía no se escribió nada. */
  get sessionId(): string | null {
    return this.hasConversation ? this._sessionId : null;
  }
  get busy(): boolean {
    return this._busy;
  }
  get costUsd(): number {
    return this._costUsd;
  }
  get model(): string | undefined {
    return this._model;
  }
  get projectRoot(): string {
    return this.opts.projectRoot;
  }
  get currentLevel(): Level {
    return this.level;
  }
  /** Subagentes que siguen corriendo. */
  get runningAgents(): number {
    return this.agentTasks.size;
  }
  get isClosed(): boolean {
    return this.closedReason !== null;
  }

  /** Cambia el nivel en caliente: aplica desde la siguiente herramienta. */
  setLevel(level: Level): void {
    this.level = level;
  }

  /** Arranca el proceso de Claude Code. */
  start(): void {
    if (this.q) return;
    const env: Record<string, string | undefined> = { ...process.env, OMNICLAUDE: '1' };
    for (const k of this.opts.stripEnv) env[k] = undefined;
    env['ANTHROPIC_API_KEY'] = undefined; // siempre la suscripción (ADR §7)

    this.q = query({
      prompt: this.queue,
      options: {
        cwd: this.opts.projectRoot,
        permissionMode: 'default',
        canUseTool: this.canUseTool,
        hooks: {
          PreToolUse: [{ hooks: [this.preToolUse], timeout: 300 }],
          UserPromptSubmit: [{ hooks: [this.promptSubmit] }],
        },
        systemPrompt: { type: 'preset', preset: 'claude_code', append: APPEND_PROMPT },
        // Convención del dueño: commits y PRs sin atribución de IA.
        settings: { attribution: { commit: '', pr: '' } },
        maxTurns: this.opts.maxTurns,
        env,
        ...(this.opts.resumeId ? { resume: this.opts.resumeId } : {}),
        ...(this._model ? { model: this._model } : {}),
        stderr: (d: string) => process.stderr.write(`[claude] ${d}`),
      },
    });
    void this.pump(this.q);
  }

  /** Envía un mensaje del dueño (o un /comando de Claude Code) a la sesión. */
  send(text: string): void {
    if (this.isClosed) return;
    if (!this.q) this.start();
    this.lastActivity = new Date();
    this._busy = true;
    if (!text.startsWith('/')) this.hasConversation = true;
    this.queue.push(text);
  }

  /** Interrumpe el turno en curso (la sesión sigue abierta). */
  async interrupt(): Promise<void> {
    await this.q?.interrupt();
  }

  /**
   * Consulta el costo acumulado sin esperar al fin del turno. Usa una API experimental del SDK
   * (versión fijada en package.json): si falla, lanza y queda el costo del último turno.
   */
  async refreshCost(): Promise<number> {
    if (this.q && !this.isClosed) {
      const usage = await this.q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true });
      this._costUsd = usage.session.total_cost_usd;
    }
    return this._costUsd;
  }

  /** Cambia el modelo en caliente. */
  async setModel(model: string): Promise<void> {
    this._model = model;
    await this.q?.setModel(model);
  }

  /** Cierra la sesión: termina la entrada y el proceso. */
  async close(reason: string): Promise<void> {
    if (this.isClosed) return;
    this.closedReason = reason;
    try {
      await this.q?.interrupt();
    } catch {
      // ya no estaba corriendo
    }
    this.queue.close();
    this.q?.close();
  }

  // ---------- Permisos ----------

  private policyContext(): PolicyContext {
    return {
      level: this.level,
      projectRoot: this.opts.projectRoot,
      currentBranch: readBranch(this.opts.projectRoot),
      baseBranch: this.opts.baseBranch,
      protectedBranches: this.opts.protectedBranches,
      extraRules: this.opts.extraRules,
      verifyScripts: this.opts.verifyScripts,
      extraDirs: [claudeMemoryDir(this.opts.projectRoot)],
    };
  }

  private readonly promptSubmit: HookCallback = () =>
    Promise.resolve({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: this.hooks.promptContext() } });

  private readonly preToolUse: HookCallback = async (input, toolUseID) => {
    if (input.hook_event_name !== 'PreToolUse') return {};
    const toolName = input.tool_name;
    const toolInput = (typeof input.tool_input === 'object' && input.tool_input !== null ? input.tool_input : {}) as Record<string, unknown>;
    if (toolName === 'AskUserQuestion') return {}; // la maneja canUseTool

    let decision = evaluate(toolName, toolInput, this.policyContext());
    if (decision.kind === 'allow' && hasEffect(decision)) {
      const problem = await this.hooks.beforeEffect(toolName, toolInput, decision);
      if (problem !== null && this.level === 'absoluto') {
        // Sin punto de restauración, absoluto no actúa solo.
        decision = { kind: 'ask', action: decision.action, sensitive: false, reason: `${decision.reason} · sin punto de restauración: ${problem}` };
      }
    }
    this.hooks.onPolicy(toolName, toolInput, decision);
    if (toolUseID) this.decisions.set(toolUseID, decision);
    this.progressFor(toolName, toolInput, decision);

    const permissionDecision = decision.kind === 'allow' ? 'allow' : decision.kind === 'deny' ? 'deny' : 'ask';
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision,
        permissionDecisionReason: `omniclaude (${this.level}): ${decision.reason}`,
      },
    };
  };

  private readonly canUseTool: CanUseTool = async (toolName, input, options): Promise<PermissionResult> => {
    if (toolName === 'AskUserQuestion') return this.handleQuestions(input, options.signal);

    // Defensa en profundidad: se reevalúa aquí también.
    const recorded = this.decisions.get(options.toolUseID);
    this.decisions.delete(options.toolUseID);
    const decision = recorded ?? evaluate(toolName, input, this.policyContext());
    if (decision.kind === 'deny') return { behavior: 'deny', message: `omniclaude: ${decision.reason}` };

    const answer = await this.hooks.askPermission(
      {
        toolName,
        input,
        level: this.level,
        reason: decision.kind === 'ask' ? decision.reason : `regla del proyecto pide confirmación (${decision.reason})`,
        sensitive: decision.kind === 'ask' && decision.sensitive,
        fromSubagent: options.agentID !== undefined,
      },
      options.signal,
    );
    switch (answer.kind) {
      case 'approve':
        if (hasEffect(decision)) await this.hooks.beforeEffect(toolName, input, decision);
        return { behavior: 'allow', updatedInput: input };
      case 'reject':
        return {
          behavior: 'deny',
          message: answer.explanation ? `El dueño rechazó la acción: ${answer.explanation}` : 'El dueño rechazó la acción.',
        };
      case 'expired':
        return { behavior: 'deny', message: 'Nadie respondió a tiempo: la acción se rechazó sola. Sigue con lo que no la necesite.' };
      case 'cancelled':
        return { behavior: 'deny', message: 'La aprobación se canceló.' };
    }
  };

  private async handleQuestions(input: Record<string, unknown>, signal: AbortSignal): Promise<PermissionResult> {
    const questions = QuestionsSchemaCheck(input);
    if (!questions) return { behavior: 'deny', message: 'omniclaude no reconoció el formato de la pregunta.' };
    const answers = await this.hooks.askQuestions(questions, signal);
    if (!answers) return { behavior: 'deny', message: 'El dueño no respondió la pregunta a tiempo. Sigue con la opción más conservadora o espera instrucciones.' };
    return { behavior: 'allow', updatedInput: { ...input, answers } };
  }

  private progressFor(toolName: string, input: Record<string, unknown>, decision: Decision): void {
    if (decision.kind !== 'allow') return;
    const cmd = typeof input['command'] === 'string' ? input['command'] : '';
    if (/\bgit\s+commit\b/.test(cmd)) void this.hooks.onProgress('📝 Haciendo commit…');
    else if (/\bgit\s+push\b/.test(cmd)) void this.hooks.onProgress('⬆️ Haciendo push…');
  }

  // ---------- Salida ----------

  private async pump(q: Query): Promise<void> {
    let reason = 'la sesión terminó';
    try {
      for await (const msg of q) await this.handle(msg);
    } catch (err) {
      reason = `error: ${err instanceof Error ? err.message : String(err)}`;
    } finally {
      this._busy = false;
      this.closedReason ??= reason;
      await this.hooks.onClosed(this.closedReason);
    }
  }

  private async handle(msg: SDKMessage): Promise<void> {
    if ('session_id' in msg && typeof msg.session_id === 'string') this._sessionId = msg.session_id;
    this.lastActivity = new Date();
    switch (msg.type) {
      case 'assistant': {
        this.hasConversation = true;
        this._busy = true; // también cuando un subagente despierta a la sesión
        const fromSub = msg.parent_tool_use_id !== null;
        for (const block of msg.message.content) {
          if (block.type === 'text' && block.text.trim()) await this.hooks.onText(block.text, fromSub);
          if (block.type === 'tool_use' && (block.name === 'Agent' || block.name === 'Task')) {
            const d = (block.input as Record<string, unknown>)['description'];
            await this.hooks.onProgress(`🤖 Subagente lanzado: ${typeof d === 'string' ? d : 'sin descripción'}`);
          }
        }
        break;
      }
      case 'user': {
        // Salida de comandos locales (/usage, /effort...) llega como texto con <local-command-stdout>.
        const content = msg.message.content;
        const text = typeof content === 'string' ? content : '';
        const m = /<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/.exec(text);
        if (m?.[1]?.trim()) await this.hooks.onCommandOutput(m[1].trim());
        break;
      }
      case 'result':
        this._busy = false;
        this._costUsd = msg.total_cost_usd;
        await this.hooks.onTurnEnd({ subtype: msg.subtype, durationMs: msg.duration_ms, costUsd: msg.total_cost_usd, isError: msg.is_error });
        break;
      case 'rate_limit_event':
        await this.hooks.onRateLimit(msg.rate_limit_info);
        break;
      case 'system':
        if (msg.subtype === 'local_command_output') await this.hooks.onCommandOutput(msg.content);
        else if (msg.subtype === 'api_retry') {
          if (msg.usage_limit) await this.hooks.onUsageLimit(msg.usage_limit.rate_limit_type, msg.usage_limit.resets_at);
        } else if (msg.subtype === 'task_started') {
          // Solo los subagentes (no los comandos en segundo plano) se anuncian al terminar.
          if (msg.subagent_type !== undefined) this.agentTasks.set(msg.task_id, msg.description);
        } else if (msg.subtype === 'task_notification') {
          const desc = this.agentTasks.get(msg.task_id);
          if (desc !== undefined) {
            this.agentTasks.delete(msg.task_id);
            const label = msg.status === 'completed' ? '✅ Subagente terminó' : msg.status === 'failed' ? '❌ Subagente falló' : '⏹️ Subagente detenido';
            await this.hooks.onProgress(`${label}: ${desc}`);
          }
        }
        break;
      case 'conversation_reset':
        await this.hooks.onProgress('🧹 Conversación reiniciada (/clear).');
        break;
      default:
        break;
    }
  }
}
