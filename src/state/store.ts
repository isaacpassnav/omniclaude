import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { LEVELS } from '../policy/types.js';

const OwnerSchema = z.object({ chatId: z.number().int(), pairedAt: z.string().optional() });
const TotpSchema = z.object({ secret: z.string().min(16), lastCounter: z.number().int() });
const LockSchema = z.object({ reason: z.string(), at: z.string() });

const SessionSchema = z.object({
  /** Carpeta del proyecto (el repo principal). */
  project: z.string(),
  /** Carpeta de trabajo: la misma o un worktree. */
  dir: z.string(),
  sessionId: z.string().nullable(),
  level: z.enum(LEVELS),
  model: z.string().nullable(),
  paused: z.boolean(),
  busy: z.boolean(),
  /** Descripción de lo que esperaba respuesta. */
  pending: z.array(z.string()),
  /** Cuándo se libera el límite de uso que pausó la sesión (ms), o null. */
  limitUntil: z.number().nullable().default(null),
});

/** Sesión abierta, para reabrirla si el bot se reinicia. No guarda mensajes. */
export type SavedSession = z.infer<typeof SessionSchema>;

/** Error de estado local (otra instancia corriendo, candado activo...). */
export class StateError extends Error {
  override readonly name = 'StateError';
}

/**
 * Estado persistente mínimo en `.omniclaude/`: dueño emparejado, candado de pánico e
 * instancia única. Nada de esto se versiona.
 */
export class StateStore {
  readonly dir: string;

  constructor(dir: string) {
    this.dir = resolve(dir);
    mkdirSync(this.dir, { recursive: true });
  }

  private file(name: string): string {
    return join(this.dir, name);
  }

  /** chat_id del dueño, o null si aún no se emparejó. */
  getOwner(): number | null {
    const f = this.file('owner.json');
    if (!existsSync(f)) return null;
    const parsed = OwnerSchema.safeParse(JSON.parse(readFileSync(f, 'utf8')));
    return parsed.success ? parsed.data.chatId : null;
  }

  /** Guarda el chat_id del dueño. */
  setOwner(chatId: number): void {
    writeFileSync(this.file('owner.json'), JSON.stringify({ chatId, pairedAt: new Date().toISOString() }));
  }

  /** Clave TOTP y último código usado, o null si no se configuró. */
  getTotp(): { secret: string; lastCounter: number } | null {
    const f = this.file('totp.json');
    if (!existsSync(f)) return null;
    const parsed = TotpSchema.safeParse(JSON.parse(readFileSync(f, 'utf8')));
    return parsed.success ? parsed.data : null;
  }

  /** Guarda la clave TOTP (CLI local) o avanza el último código usado. */
  setTotp(secret: string, lastCounter: number): void {
    writeFileSync(this.file('totp.json'), JSON.stringify({ secret, lastCounter }));
  }

  /** Sesión que estaba abierta al apagarse el bot, o null. Un archivo ilegible cuenta como null. */
  getSession(): SavedSession | null {
    const f = this.file('session.json');
    if (!existsSync(f)) return null;
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(f, 'utf8'));
    } catch {
      return null; // archivo dañado: se empieza sin sesión
    }
    const parsed = SessionSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  }

  /** Guarda la sesión abierta; null la olvida. */
  setSession(session: SavedSession | null): void {
    if (session === null) rmSync(this.file('session.json'), { force: true });
    else this.writeAtomic('session.json', JSON.stringify(session));
  }

  /** Señal de vida que lee `omni status`. */
  setHeartbeat(telegramAt: Date | null): void {
    this.writeAtomic('heartbeat.json', JSON.stringify({ pid: process.pid, telegramAt: telegramAt?.toISOString() ?? null }));
  }

  /** Un corte de luz a media escritura no deja el archivo a medias. */
  private writeAtomic(name: string, text: string): void {
    const tmp = this.file(`${name}.tmp`);
    writeFileSync(tmp, text);
    renameSync(tmp, this.file(name));
  }

  /** Motivo del candado de pánico, o null si no hay candado. */
  getLock(): { reason: string; at: string } | null {
    const f = this.file('LOCKED');
    if (!existsSync(f)) return null;
    const parsed = LockSchema.safeParse(JSON.parse(readFileSync(f, 'utf8')));
    return parsed.success ? parsed.data : { reason: 'candado ilegible', at: '?' };
  }

  /** Activa el candado. Solo se quita desde la laptop con `pnpm unlock`. */
  setLock(reason: string): void {
    writeFileSync(this.file('LOCKED'), JSON.stringify({ reason, at: new Date().toISOString() }));
  }

  /** Quita el candado (solo lo usa el CLI local). */
  clearLock(): void {
    rmSync(this.file('LOCKED'), { force: true });
  }

  /**
   * Toma el lock de instancia única. Lanza {@link StateError} si otra instancia sigue viva.
   * @returns función para liberarlo.
   */
  acquireInstance(): () => void {
    const f = this.file('bot.pid');
    if (existsSync(f)) {
      const pid = Number(readFileSync(f, 'utf8'));
      if (Number.isInteger(pid) && pid !== process.pid && isAlive(pid) && isBot(pid)) {
        throw new StateError(`Ya hay un omniclaude corriendo (PID ${pid}).`);
      }
    }
    writeFileSync(f, String(process.pid));
    return () => {
      rmSync(f, { force: true });
    };
  }
}

/** Windows reutiliza los PID tras reiniciar: confirma que el proceso sea el bot. */
function isBot(pid: number): boolean {
  if (process.platform !== 'win32') return true;
  try {
    const cmd = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-Command', `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`],
      { encoding: 'utf8', timeout: 15_000, windowsHide: true },
    );
    return /src[\\/]main\.ts/.test(cmd);
  } catch {
    return true; // ante la duda, no arrancar dos
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM = existe pero sin permiso para señalarlo.
    return err instanceof Error && 'code' in err && err.code === 'EPERM';
  }
}
