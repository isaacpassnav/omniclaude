/**
 * Prototipo desechable (etapa 0, ADR 0001 §8).
 * Demuestra: mensaje → Claude → salida literal → pedido de permiso → aprobación desde Telegram.
 * Sin niveles, sin persistencia de sesión. Solo trabaja sobre el repo sandbox.
 */
import { randomInt, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { Bot, InlineKeyboard, type Context } from 'grammy';
import {
  query,
  type CanUseTool,
  type PermissionResult,
  type HookCallback,
  type Query,
  type SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';

// ---------- Configuración ----------

const Env = z.object({
  TELEGRAM_TOKEN: z.string().min(20, 'TELEGRAM_TOKEN falta o es inválido'),
  SPIKE_CWD: z.string().default('D:\\workDev\\omniclaude-sandbox'),
  APPROVAL_TIMEOUT_MIN: z.coerce.number().int().positive().default(10),
});
const env = Env.parse(process.env);

const STATE_DIR = join(process.cwd(), '.omniclaude');
const OWNER_FILE = join(STATE_DIR, 'owner.json');
const TG_LIMIT = 4000; // margen bajo 4096

if (process.env['ANTHROPIC_API_KEY']) {
  console.warn('⚠️  ANTHROPIC_API_KEY está definida: Claude Code la usará en vez de tu suscripción.');
}

// ---------- Redacción mínima (la real llega en la etapa 1) ----------

const SECRET_PATTERNS: RegExp[] = [
  /sk-ant-[A-Za-z0-9_-]{10,}/g,
  /\b\d{8,10}:[A-Za-z0-9_-]{30,}\b/g, // token de bot de Telegram
  /gh[pousr]_[A-Za-z0-9]{20,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /(Bearer\s+)[A-Za-z0-9._-]{16,}/gi,
  /(\/\/[^:/\s]+:)[^@/\s]+@/g, // usuario:contraseña@ en URLs
];

/** Reemplaza secretos reconocibles por [REDACTADO]. */
function redact(text: string): string {
  let out = text;
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, (m: string, prefix?: string) =>
      typeof prefix === 'string' && m.startsWith(prefix) ? `${prefix}[REDACTADO]` : '[REDACTADO]',
    );
  }
  return out;
}

// ---------- Emparejamiento del dueño ----------

/** Lee el chat_id del dueño guardado, o null si aún no se emparejó. */
function loadOwner(): number | null {
  if (!existsSync(OWNER_FILE)) return null;
  const parsed = z.object({ chatId: z.number().int() }).safeParse(JSON.parse(readFileSync(OWNER_FILE, 'utf8')));
  return parsed.success ? parsed.data.chatId : null;
}

let ownerChatId = loadOwner();
const pairingCode = String(randomInt(100000, 1000000));
if (ownerChatId === null) {
  console.log(`\n🔑 Código de emparejamiento: ${pairingCode}\n   En Telegram envía al bot:  /start ${pairingCode}\n`);
} else {
  console.log(`Dueño emparejado (chat ${ownerChatId}).`);
}

// ---------- Cola de mensajes hacia Claude ----------

/** Cola asíncrona que alimenta el prompt en streaming del SDK. Nunca se cierra sola. */
class MessageQueue implements AsyncIterable<SDKUserMessage> {
  private items: SDKUserMessage[] = [];
  private waiter: ((m: SDKUserMessage) => void) | null = null;

  push(text: string): void {
    const msg: SDKUserMessage = {
      type: 'user',
      message: { role: 'user', content: text },
      parent_tool_use_id: null,
    };
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w(msg);
    } else {
      this.items.push(msg);
    }
  }

  async *[Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    for (;;) {
      const next = this.items.shift();
      if (next) {
        yield next;
        continue;
      }
      yield await new Promise<SDKUserMessage>((resolve) => {
        this.waiter = resolve;
      });
    }
  }
}

// ---------- Telegram ----------

const bot = new Bot(env.TELEGRAM_TOKEN);

/** Envía texto plano partido en trozos sin romper bloques ``` cuando sea posible. */
async function send(text: string, keyboard?: InlineKeyboard): Promise<void> {
  if (ownerChatId === null) return;
  const clean = redact(text).trim();
  if (!clean) return;
  const chunks = splitMessage(clean, TG_LIMIT);
  for (let i = 0; i < chunks.length; i++) {
    const isLast = i === chunks.length - 1;
    await bot.api.sendMessage(ownerChatId, chunks[i] ?? '', isLast && keyboard ? { reply_markup: keyboard } : {});
  }
}

/** Parte por líneas; si un corte cae dentro de un bloque de código, lo cierra y reabre. */
function splitMessage(text: string, limit: number): string[] {
  const out: string[] = [];
  let current = '';
  let inFence = false;
  for (const line of text.split('\n')) {
    const candidate = current ? `${current}\n${line}` : line;
    if (candidate.length > limit - 8 && current) {
      out.push(inFence ? `${current}\n\`\`\`` : current);
      current = inFence ? `\`\`\`\n${line}` : line;
    } else {
      current = candidate;
    }
    if (line.trimStart().startsWith('```')) inFence = !inFence;
    while (current.length > limit - 8) {
      out.push(current.slice(0, limit - 8));
      current = current.slice(limit - 8);
    }
  }
  if (current) out.push(current);
  return out;
}

// ---------- Esperas pendientes (botones / texto libre) ----------

type Pending = { resolve: (value: string) => void; timer: NodeJS.Timeout };
const pendingButtons = new Map<string, Pending>();
let pendingFreeText: ((text: string) => void) | null = null;

/** Espera la respuesta de un botón con id dado; expira con "timeout". */
function waitButton(id: string, signal: AbortSignal): Promise<string> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => finish('timeout'), env.APPROVAL_TIMEOUT_MIN * 60_000);
    const finish = (v: string): void => {
      clearTimeout(timer);
      pendingButtons.delete(id);
      resolve(v);
    };
    pendingButtons.set(id, { resolve: finish, timer });
    signal.addEventListener('abort', () => finish('aborted'), { once: true });
  });
}

/** Espera el siguiente mensaje de texto del dueño. */
function waitFreeText(): Promise<string> {
  return new Promise((resolve) => {
    pendingFreeText = (t) => {
      pendingFreeText = null;
      resolve(t);
    };
  });
}

const newId = (): string => randomBytes(4).toString('hex');

// ---------- AskUserQuestion ----------

const AskInput = z.object({
  questions: z.array(
    z.object({
      question: z.string(),
      header: z.string().optional(),
      multiSelect: z.boolean().optional(),
      options: z.array(z.object({ label: z.string(), description: z.string().optional() })),
    }),
  ),
});

/** Pregunta por Telegram cada pregunta de AskUserQuestion y arma `answers`. */
async function handleQuestions(input: Record<string, unknown>, signal: AbortSignal): Promise<PermissionResult> {
  const parsed = AskInput.safeParse(input);
  if (!parsed.success) return { behavior: 'deny', message: 'Formato de pregunta no reconocido por el bot.' };
  const answers: Record<string, string> = {};

  for (const q of parsed.data.questions) {
    const id = newId();
    const body = [
      `❓ ${q.header ? `[${q.header}] ` : ''}${q.question}`,
      '',
      ...q.options.map((o, i) => `${i + 1}. ${o.label}${o.description ? ` — ${o.description}` : ''}`),
      q.multiSelect ? '\n(Marca varias y pulsa Enviar)' : '',
    ].join('\n');

    if (q.multiSelect) {
      const selected = new Set<number>();
      const kb = (): InlineKeyboard => {
        const k = new InlineKeyboard();
        q.options.forEach((o, i) => k.text(`${selected.has(i) ? '✅' : '⬜'} ${o.label}`, `q:${id}:t${i}`).row());
        return k.text('✏️ Otro', `q:${id}:o`).text('📨 Enviar', `q:${id}:s`);
      };
      await send(body, kb());
      for (;;) {
        const v = await waitButton(id, signal);
        if (v.startsWith('t')) {
          const i = Number(v.slice(1));
          if (selected.has(i)) selected.delete(i);
          else selected.add(i);
          lastKeyboardEdit?.(kb());
          continue;
        }
        if (v === 'o') {
          await send('✏️ Escribe tu respuesta:');
          answers[q.question] = await waitFreeText();
        } else if (v === 's') {
          answers[q.question] = [...selected].map((i) => q.options[i]?.label ?? '').join(', ');
        } else {
          return { behavior: 'deny', message: `Sin respuesta del usuario (${v}).` };
        }
        break;
      }
    } else {
      const k = new InlineKeyboard();
      q.options.forEach((o, i) => k.text(o.label, `q:${id}:${i}`).row());
      k.text('✏️ Otro', `q:${id}:o`);
      await send(body, k);
      const v = await waitButton(id, signal);
      if (v === 'o') {
        await send('✏️ Escribe tu respuesta:');
        answers[q.question] = await waitFreeText();
      } else if (/^\d+$/.test(v)) {
        answers[q.question] = q.options[Number(v)]?.label ?? '';
      } else {
        return { behavior: 'deny', message: `Sin respuesta del usuario (${v}).` };
      }
    }
  }
  return { behavior: 'allow', updatedInput: { ...input, answers } };
}

// Último teclado de multiselección, para refrescar los ✅ al pulsar.
let lastKeyboardEdit: ((kb: InlineKeyboard) => void) | null = null;

// ---------- Permisos ----------

const canUseTool: CanUseTool = async (toolName, input, { signal }) => {
  if (toolName === 'AskUserQuestion') return handleQuestions(input, signal);

  const id = newId();
  const detail = JSON.stringify(input, null, 2).slice(0, 3000);
  const kb = new InlineKeyboard()
    .text('✅ Aprobar', `p:${id}:a`)
    .text('❌ Rechazar', `p:${id}:r`)
    .row()
    .text('💬 Rechazar y explicar', `p:${id}:e`);
  await send(`🔐 Permiso: ${toolName}\n\n${detail}\n\n(Expira en ${env.APPROVAL_TIMEOUT_MIN} min)`, kb);

  const v = await waitButton(id, signal);
  if (v === 'a') return { behavior: 'allow', updatedInput: input };
  if (v === 'e') {
    await send('💬 ¿Por qué lo rechazas?');
    const why = await waitFreeText();
    return { behavior: 'deny', message: `El usuario rechazó: ${why}` };
  }
  if (v === 'timeout') await send(`⌛ Permiso de ${toolName} expirado: rechazado.`);
  return { behavior: 'deny', message: v === 'r' ? 'El usuario rechazó la acción.' : `Rechazado (${v}).` };
};

// Hook mínimo de política: .env prohibido siempre (demo de la capa de hooks).
const denyDotEnv: HookCallback = async (input) => {
  const text = JSON.stringify(input);
  if (/(^|[\\/"\s])\.env(\.|"|\s|$)/.test(text) && !text.includes('.env.example')) {
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: 'omniclaude: acceder a .env está prohibido.',
      },
    };
  }
  return {};
};

// ---------- Sesión Claude ----------

const queue = new MessageQueue();
let session: Query | null = null;

/** Arranca la sesión (una sola) y reenvía su salida a Telegram. */
function startSession(): void {
  session = query({
    prompt: queue,
    options: {
      cwd: env.SPIKE_CWD,
      permissionMode: 'default',
      canUseTool,
      hooks: { PreToolUse: [{ hooks: [denyDotEnv] }] },
      systemPrompt: {
        type: 'preset',
        preset: 'claude_code',
        append:
          'Te controlan desde Telegram por un bot. Cuando ofrezcas opciones al usuario, usa la herramienta AskUserQuestion en vez de listarlas en texto.',
      },
      stderr: (d: string) => process.stderr.write(`[claude] ${d}`),
    },
  });
  void pump(session);
}

async function pump(q: Query): Promise<void> {
  try {
    for await (const msg of q) {
      switch (msg.type) {
        case 'assistant': {
          const prefix = msg.parent_tool_use_id ? '🤖 [subagente]\n' : '';
          for (const block of msg.message.content) {
            if (block.type === 'text') await send(prefix + block.text);
          }
          break;
        }
        case 'result':
          await send(
            `🏁 Turno terminado (${msg.subtype}) · ${(msg.duration_ms / 1000).toFixed(0)} s · $${msg.total_cost_usd.toFixed(3)} est.`,
          );
          break;
        case 'rate_limit_event': {
          const r = msg.rate_limit_info;
          console.log('[rate_limit]', JSON.stringify(r));
          if (r.status !== 'allowed') {
            await send(`⚠️ Límite de uso: ${r.status} (${r.rateLimitType ?? '?'}) · ${r.utilization ?? '?'}`);
          }
          break;
        }
        case 'system':
          console.log(`[system:${msg.subtype}]`, msg.subtype === 'init' ? msg.session_id : '');
          break;
        default:
          console.log(`[${msg.type}]`, 'subtype' in msg ? msg.subtype : '');
      }
    }
    await send('⏹️ La sesión de Claude terminó.');
  } catch (err) {
    console.error(err);
    await send(`💥 Error en la sesión: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    session = null;
  }
}

// ---------- Rutas del bot ----------

bot.command('start', async (ctx) => {
  if (ownerChatId !== null) return; // ya emparejado: no responder a nadie más por /start
  if (ctx.chat.type !== 'private' || ctx.match.trim() !== pairingCode) {
    console.warn(`Intento de emparejamiento rechazado desde chat ${ctx.chat.id}`);
    return;
  }
  ownerChatId = ctx.chat.id;
  mkdirSync(STATE_DIR, { recursive: true });
  writeFileSync(OWNER_FILE, JSON.stringify({ chatId: ownerChatId }));
  console.log(`✅ Emparejado con chat ${ownerChatId}`);
  await ctx.reply('✅ Emparejado. Escríbeme una instrucción para Claude (trabaja en el sandbox).');
});

// Allowlist: todo lo que no sea del dueño se ignora y se registra.
bot.use(async (ctx: Context, next) => {
  if (ctx.chat?.id !== ownerChatId || ownerChatId === null) {
    console.warn(`Ignorado: update de chat ${ctx.chat?.id ?? '?'}`);
    return;
  }
  await next();
});

bot.command('stop', async (ctx) => {
  if (!session) return void (await ctx.reply('No hay sesión activa.'));
  await session.interrupt();
  await ctx.reply('🛑 Interrumpido.');
});

bot.on('callback_query:data', async (ctx) => {
  const [kind, id, value] = ctx.callbackQuery.data.split(':');
  const pending = id ? pendingButtons.get(id) : undefined;
  if (!pending || !value || (kind !== 'p' && kind !== 'q')) {
    await ctx.answerCallbackQuery({ text: 'Ya no está vigente.' });
    return;
  }
  if (kind === 'q' && value.startsWith('t')) {
    lastKeyboardEdit = (kb) => void ctx.editMessageReplyMarkup({ reply_markup: kb }).catch(() => undefined);
    await ctx.answerCallbackQuery();
    pending.resolve(value);
    return;
  }
  await ctx.answerCallbackQuery({ text: 'Recibido' });
  await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => undefined);
  pending.resolve(value);
});

bot.on('message:text', async (ctx) => {
  if (pendingFreeText) return pendingFreeText(ctx.message.text);
  if (!session) startSession();
  queue.push(ctx.message.text);
});

bot.catch((err) => console.error('Error de Telegram:', err.message));

await bot.start({
  drop_pending_updates: true,
  onStart: (me) => console.log(`Bot @${me.username} escuchando (sandbox: ${env.SPIKE_CWD}).`),
});
