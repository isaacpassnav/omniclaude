import { GrammyError, type Api, type InlineKeyboard } from 'grammy';
import type { Redactor } from '../security/redact.js';
import type { AuditLog } from '../audit/audit.js';
import { splitMessage, TG_LIMIT } from './format.js';

interface Item {
  text: string;
  keyboard?: InlineKeyboard;
  /** Se puede juntar con otros textos seguidos. */
  groupable: boolean;
}

/** Cuánto se insiste sin red antes de descartar un mensaje. */
const OFFLINE_LIMIT_MS = 2 * 3_600_000;

/**
 * Único punto de salida hacia Telegram: redacta, agrupa textos seguidos (ventana corta),
 * parte mensajes largos, respeta el orden y reintenta ante límites de Telegram (429).
 */
export class Outbox {
  private queue: Item[] = [];
  private timer: NodeJS.Timeout | null = null;
  private sending: Promise<void> = Promise.resolve();

  constructor(
    private readonly api: Api,
    private readonly getChatId: () => number | null,
    private readonly redactor: Redactor,
    private readonly audit: AuditLog,
    private readonly groupWindowMs = 1500,
  ) {}

  /** Texto de Claude: se agrupa con los que lleguen seguidos. */
  text(text: string): void {
    this.queue.push({ text, groupable: true });
    this.schedule();
  }

  /** Mensaje inmediato (con botones opcionales). Vacía primero lo agrupado. */
  async now(text: string, keyboard?: InlineKeyboard): Promise<number | null> {
    this.flushQueue();
    let messageId: number | null = null;
    this.sending = this.sending.then(async () => {
      messageId = await this.deliver(text, keyboard);
    });
    await this.sending;
    return messageId;
  }

  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.flushQueue();
    }, this.groupWindowMs);
  }

  private flushQueue(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.queue.length === 0) return;
    const items = this.queue;
    this.queue = [];
    // Junta textos seguidos mientras quepan en un mensaje.
    const batches: string[] = [];
    for (const it of items) {
      const last = batches.at(-1);
      if (last !== undefined && it.groupable && last.length + it.text.length + 2 < TG_LIMIT) {
        batches[batches.length - 1] = `${last}\n\n${it.text}`;
      } else {
        batches.push(it.text);
      }
    }
    for (const b of batches) {
      this.sending = this.sending.then(async () => {
        await this.deliver(b);
      });
    }
  }

  private async deliver(rawText: string, keyboard?: InlineKeyboard): Promise<number | null> {
    const chatId = this.getChatId();
    if (chatId === null) return null;
    const text = this.redactor.redact(rawText).trim();
    if (!text) return null;
    const chunks = splitMessage(text);
    let lastId: number | null = null;
    for (let i = 0; i < chunks.length; i++) {
      const isLast = i === chunks.length - 1;
      const chunk = chunks[i] ?? '';
      lastId = await this.sendWithRetry(chatId, chunk, isLast ? keyboard : undefined);
    }
    this.audit.write('outbound', { chars: text.length, parts: chunks.length, preview: text.slice(0, 200) });
    return lastId;
  }

  private async sendWithRetry(chatId: number, text: string, keyboard?: InlineKeyboard): Promise<number | null> {
    const deadline = Date.now() + OFFLINE_LIMIT_MS;
    let limited = 0;
    for (let attempt = 0; ; attempt++) {
      try {
        const m = await this.api.sendMessage(chatId, text, keyboard ? { reply_markup: keyboard } : {});
        return m.message_id;
      } catch (err) {
        if (err instanceof GrammyError && err.error_code === 429 && limited++ < 5) {
          const wait = (err.parameters.retry_after ?? 2) * 1000;
          await new Promise((r) => setTimeout(r, wait));
          continue;
        }
        if (!(err instanceof GrammyError) && Date.now() < deadline) {
          // Red caída: se insiste para no perder un pedido de permiso; el orden se mantiene.
          await new Promise((r) => setTimeout(r, Math.min(1000 * 2 ** attempt, 30_000)));
          continue;
        }
        console.error('No pude enviar a Telegram:', err instanceof Error ? err.message : err);
        return null;
      }
    }
  }
}
