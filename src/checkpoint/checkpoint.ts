/**
 * Puntos de restauración en refs ocultas de git (`refs/omniclaude/checkpoints/*`).
 * Usan un índice temporal: no tocan la rama, el historial ni el staging del dueño.
 * Incluyen lo que no tiene commit; excluyen lo ignorado por git y los archivos de secretos.
 */
import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { isInside, isSensitivePath } from '../policy/paths.js';

const REF_PREFIX = 'refs/omniclaude/checkpoints/';
const ID_RE = /^\d{8}-\d{6}-\d{3}$/;
const IDENTITY = {
  GIT_AUTHOR_NAME: 'omniclaude',
  GIT_AUTHOR_EMAIL: 'omniclaude@localhost',
  GIT_COMMITTER_NAME: 'omniclaude',
  GIT_COMMITTER_EMAIL: 'omniclaude@localhost',
};

/** Un punto de restauración. */
export interface Checkpoint {
  id: string;
  sha: string;
  tree: string;
  createdAt: Date;
  /** Rama en la que se creó ("" si no había). */
  branch: string;
  label: string;
}

/** Un archivo que cambiaría al volver a un checkpoint. */
export interface Change {
  action: 'restore' | 'delete';
  path: string;
}

/** Error al crear o aplicar un checkpoint. */
export class CheckpointError extends Error {
  override readonly name = 'CheckpointError';
}

/** Crea, lista y aplica checkpoints de un repo. Las operaciones se serializan. */
export class CheckpointStore {
  private tail: Promise<unknown> = Promise.resolve();
  private lastStamp = 0;

  constructor(
    private readonly root: string,
    private readonly keep = 50,
  ) {}

  /** Indica si la carpeta es la raíz de un repo git (requisito para los checkpoints). */
  async isSupported(): Promise<boolean> {
    try {
      const top = (await this.git(['rev-parse', '--show-toplevel'])).trim();
      return (await realpath(top)).toLowerCase() === (await realpath(this.root)).toLowerCase();
    } catch {
      return false;
    }
  }

  /** Guarda el estado actual. Si nada cambió desde el último, devuelve ese mismo. */
  create(label: string): Promise<Checkpoint> {
    return this.serial(() => this.createNow(label));
  }

  /** Checkpoints del más nuevo al más viejo. */
  async list(): Promise<Checkpoint[]> {
    const out = await this.git([
      'for-each-ref',
      '--sort=-refname',
      '--format=%(refname)%09%(objectname)%09%(tree)%09%(subject)%09%(contents:body)%00',
      REF_PREFIX,
    ]);
    return out.split('\0').flatMap((raw) => {
      const [ref = '', sha = '', tree = '', label = '', branch = ''] = raw.trim().split('\t');
      const id = ref.slice(REF_PREFIX.length);
      return ID_RE.test(id) ? [{ id, sha, tree, label, branch: branch.trim(), createdAt: parseId(id) }] : [];
    });
  }

  /** Busca un checkpoint por id. */
  async get(id: string): Promise<Checkpoint | null> {
    return (await this.list()).find((c) => c.id === id) ?? null;
  }

  /** Qué archivos cambiarían al volver a `target` desde el estado actual. */
  preview(target: Checkpoint): Promise<Change[]> {
    return this.serial(async () => this.diff(await this.snapshotTree(), target.tree));
  }

  /**
   * Devuelve los archivos al estado de `target`. Antes guarda el estado actual (`before`),
   * así que la vuelta atrás también se puede deshacer. No mueve la rama ni borra commits.
   */
  restore(target: Checkpoint): Promise<{ before: Checkpoint; changes: Change[] }> {
    return this.serial(async () => {
      const before = await this.createNow(`antes de volver a ${target.id}`);
      const changes = await this.diff(before.tree, target.tree);
      await this.apply(target, changes);
      return { before, changes };
    });
  }

  // ---------- Interno ----------

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.tail.then(fn, fn);
    this.tail = run.catch(() => undefined);
    return run;
  }

  private async createNow(label: string): Promise<Checkpoint> {
    const tree = await this.snapshotTree();
    const branch = (await this.git(['branch', '--show-current'])).trim();
    const existing = await this.list();
    const latest = existing[0];
    if (latest?.tree === tree && latest.branch === branch) return latest;

    const parent = await this.git(['rev-parse', '--verify', '-q', 'HEAD']).then((s) => s.trim(), () => '');
    const subject = label.replace(/\s+/g, ' ').slice(0, 100) || 'checkpoint';
    const args = ['commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', subject];
    if (branch) args.push('-m', branch);
    const sha = (await this.git(args, IDENTITY)).trim();
    // Ids únicos y crecientes aunque se creen dos en el mismo milisegundo o el reloj retroceda.
    const newest = latest ? latest.createdAt.getTime() : 0;
    this.lastStamp = Math.max(Date.now(), this.lastStamp + 1, newest + 1);
    const createdAt = new Date(this.lastStamp);
    const id = formatId(createdAt);
    await this.git(['update-ref', REF_PREFIX + id, sha]);
    for (const old of existing.slice(this.keep - 1)) await this.git(['update-ref', '-d', REF_PREFIX + old.id, old.sha]);
    return { id, sha, tree, createdAt, branch, label: subject };
  }

  /** Escribe el árbol de trabajo como objeto git usando un índice temporal. */
  private async snapshotTree(): Promise<string> {
    return this.withTempIndex(async (index, env) => {
      const real = resolve(this.root, (await this.git(['rev-parse', '--git-path', 'index'])).trim());
      await copyFile(real, index).catch((err: unknown) => {
        if (!(err instanceof Error && 'code' in err && err.code === 'ENOENT')) throw err; // repo sin índice aún
      });
      await this.git(['add', '-A', '--', '.'], env);
      const files = (await this.git(['ls-files', '-z'], env)).split('\0').filter((f) => f && isSensitivePath(f));
      if (files.length > 0) await this.git(['update-index', '--force-remove', '-z', '--stdin'], env, files.join('\0') + '\0');
      return (await this.git(['write-tree'], env)).trim();
    });
  }

  private async diff(from: string, to: string): Promise<Change[]> {
    const out = await this.git(['diff-tree', '-r', '-z', '--no-renames', '--name-status', from, to]);
    const parts = out.split('\0');
    const changes: Change[] = [];
    for (let i = 0; i + 1 < parts.length; i += 2) {
      changes.push({ action: parts[i] === 'D' ? 'delete' : 'restore', path: parts[i + 1] ?? '' });
    }
    return changes;
  }

  private async apply(target: Checkpoint, changes: Change[]): Promise<void> {
    const root = await realpath(this.root);
    // Primero se borra: un archivo puede ocupar el lugar de una carpeta del checkpoint.
    for (const c of changes.filter((x) => x.action === 'delete')) {
      const full = join(root, c.path);
      const parent = await realpath(dirname(full)).catch(() => null);
      if (parent === null) continue; // la carpeta ya no existe
      if (!isInside(parent, root)) throw new CheckpointError(`No toco ${c.path}: su carpeta apunta fuera del proyecto.`);
      await rm(full, { force: true });
    }
    const files = changes.filter((x) => x.action === 'restore').map((x) => x.path);
    if (files.length === 0) return;
    await this.withTempIndex(async (_index, env) => {
      await this.git(['read-tree', target.tree], env);
      await this.git(['checkout-index', '-f', '-z', '--stdin'], env, files.join('\0') + '\0');
    });
  }

  private async withTempIndex<T>(fn: (index: string, env: Record<string, string>) => Promise<T>): Promise<T> {
    const dir = await mkdtemp(join(tmpdir(), 'omni-idx-'));
    const index = join(dir, 'index');
    try {
      return await fn(index, { GIT_INDEX_FILE: index });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  private git(args: string[], env: Record<string, string> = {}, stdin?: string): Promise<string> {
    return new Promise((done, fail) => {
      const child = execFile(
        'git',
        ['-C', this.root, ...args],
        { encoding: 'utf8', timeout: 60_000, maxBuffer: 64 * 1024 * 1024, windowsHide: true, env: { ...process.env, ...env } },
        (err, stdout, stderr) => {
          if (err) fail(new CheckpointError(`git ${args[0] ?? ''}: ${stderr.trim().split('\n').at(-1) ?? err.message}`));
          else done(stdout);
        },
      );
      child.stdin?.on('error', () => undefined); // git terminó antes de leer: lo informa el callback
      child.stdin?.end(stdin ?? '');
    });
  }
}

function formatId(d: Date): string {
  const s = d.toISOString();
  return `${s.slice(0, 10).replace(/-/g, '')}-${s.slice(11, 19).replace(/:/g, '')}-${s.slice(20, 23)}`;
}

function parseId(id: string): Date {
  const m = /^(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)(\d\d)-(\d{3})$/.exec(id);
  return m ? new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}.${m[7]}Z`) : new Date(0);
}

/**
 * Copia a `backupRoot` un archivo que está fuera de git antes de que Claude lo cambie.
 * @returns ruta de la copia, o null si el archivo aún no existe.
 */
export async function backupFile(file: string, backupRoot: string): Promise<string | null> {
  const info = await stat(file).catch(() => null);
  if (!info) return null;
  if (!info.isFile()) throw new CheckpointError(`No es un archivo: ${file}`);
  const dir = join(backupRoot, formatId(new Date()));
  await mkdir(dir, { recursive: true });
  const target = join(dir, basename(file));
  await copyFile(file, target);
  return target;
}
