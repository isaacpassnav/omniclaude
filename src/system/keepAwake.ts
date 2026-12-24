import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/** Estado de la laptop: despierta con corriente, en batería (puede suspenderse), o sin control. */
export type AwakeState = 'awake' | 'battery' | 'error' | 'off';

/**
 * Evita que Windows se suspenda mientras el bot corre con corriente. No toca el plan de
 * energía: usa SetThreadExecutionState desde un proceso auxiliar que muere con el bot.
 */
export class KeepAwake {
  private child: ChildProcess | null = null;
  private _state: AwakeState = 'off';

  constructor(private readonly onChange: (state: AwakeState) => void) {}

  get state(): AwakeState {
    return this._state;
  }

  /** Arranca el proceso auxiliar (solo en Windows). */
  start(): void {
    if (this.child || process.platform !== 'win32') return;
    const script = fileURLToPath(new URL('../../scripts/keep-awake.ps1', import.meta.url));
    const env = { ...process.env };
    delete env['TELEGRAM_TOKEN'];
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-ParentId', String(process.pid)],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], env },
    );
    this.child = child;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (data: string) => {
      const last = data.trim().split(/\s+/).at(-1);
      if (last === 'awake' || last === 'battery' || last === 'error') this.set(last);
    });
    child.on('error', () => {
      this.set('error');
    });
    child.on('exit', () => {
      this.child = null;
      if (this._state !== 'off') this.set('error');
    });
  }

  /** Devuelve a Windows el control de la suspensión. */
  stop(): void {
    this._state = 'off';
    this.child?.kill();
    this.child = null;
  }

  private set(state: AwakeState): void {
    if (state === this._state) return;
    this._state = state;
    this.onChange(state);
  }
}
