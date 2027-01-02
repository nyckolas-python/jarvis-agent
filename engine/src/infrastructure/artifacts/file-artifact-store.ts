import { constants } from 'node:fs';
import { mkdirSync } from 'node:fs';
import { mkdir, open, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { ArtifactNameSchema, type ArtifactName } from '@jarvis/shared';
import type {
  ArtifactBlob,
  ArtifactFile,
  ArtifactStore,
  ExplainPage,
} from '../../application/ports/artifact-store.js';
import { InvalidInputError, NotFoundError } from '../../application/errors.js';

const TASK_ID = /^T-\d+$/;

/** ADR-0033: not one of the five SDD artifact names, so the artifact routes never list or serve it. */
const EXPLAIN_FILE = 'explain.html';

/** ADR-0014: what GitHub renders inline in a PR body. */
const IMAGE_TYPES: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

/** True when `path` is inside `root` — `..` and absolute paths are not. */
function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== '' && !rel.startsWith(`..${sep}`) && rel !== '..' && !rel.startsWith(sep);
}

/** SDD artifacts under `<tasksDir>/<taskId>/`; only the five known names are addressable. */
/** Not through a link: a sandboxed executor can write here and point one anywhere on the host. */
async function readPlain(file: string) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    return await Promise.all([handle.readFile('utf8'), handle.stat()]);
  } finally {
    await handle.close();
  }
}

export class FileArtifactStore implements ArtifactStore {
  constructor(private readonly tasksDir: string) {}

  dirFor(taskId: string): string {
    if (!TASK_ID.test(taskId)) throw new Error(`Invalid task id: ${JSON.stringify(taskId)}`);
    const dir = join(this.tasksDir, taskId);
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  async remove(taskId: string): Promise<void> {
    if (!TASK_ID.test(taskId)) throw new Error(`Invalid task id: ${JSON.stringify(taskId)}`);
    await rm(join(this.tasksDir, taskId), { recursive: true, force: true });
  }

  async read(taskId: string, name: ArtifactName): Promise<ArtifactFile> {
    const known = ArtifactNameSchema.parse(name);
    const file = join(this.dirFor(taskId), known);
    try {
      const [content, info] = await readPlain(file);
      return { name: known, exists: true, content, updatedAt: info.mtime.toISOString() };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { name: known, exists: false, content: null, updatedAt: null };
      }
      throw error;
    }
  }

  async readExplain(taskId: string): Promise<ExplainPage | null> {
    const file = join(this.dirFor(taskId), EXPLAIN_FILE);
    try {
      const [html, info] = await readPlain(file);
      return { html, updatedAt: info.mtime.toISOString() };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  /**
   * ADR-0014. Containment is checked twice: on the joined path, and again on the path with
   * symlinks resolved, so a link planted inside the directory cannot reach outside it.
   */
  async readImage(taskId: string, relativePath: string): Promise<ArtifactBlob> {
    const dir = await realpath(this.dirFor(taskId));
    const target = resolve(dir, relativePath);
    if (!isInside(dir, target)) {
      throw new InvalidInputError(
        `${JSON.stringify(relativePath)} is outside the task's artifacts directory`,
      );
    }

    const extension = Object.keys(IMAGE_TYPES).find((ext) => target.toLowerCase().endsWith(ext));
    if (extension === undefined) {
      throw new InvalidInputError(
        `${JSON.stringify(relativePath)} is not an image (${Object.keys(IMAGE_TYPES).join(', ')})`,
      );
    }

    let real: string;
    try {
      real = await realpath(target);
    } catch {
      throw new NotFoundError('screenshot', relativePath);
    }
    if (!isInside(dir, real)) {
      throw new InvalidInputError(
        `${JSON.stringify(relativePath)} resolves outside the task's artifacts directory`,
      );
    }

    const [bytes, info] = await Promise.all([readFile(real), stat(real)]);
    return {
      name: basename(real),
      bytes,
      contentType: IMAGE_TYPES[extension] as string,
      sizeBytes: info.size,
    };
  }

  /**
   * ADR-0022: files the engine writes for the worker (check logs, failed CI logs). Containment is
   * lexical on the way in (no absolute path, no `..` segment) and checked again on the real path
   * of the directory, so a symlink the worker planted in `checks/` cannot redirect the write.
   * The write is a temp file and a rename, so a reader never sees half a file.
   */
  async writeEngineFile(taskId: string, relativePath: string, content: string): Promise<void> {
    const segments = relativePath.split(/[\\/]/);
    if (
      relativePath === '' ||
      relativePath.includes('\0') ||
      isAbsolute(relativePath) ||
      segments.includes('..') ||
      segments.includes('')
    ) {
      throw new InvalidInputError(
        `${JSON.stringify(relativePath)} is outside the task's artifacts directory`,
      );
    }
    const root = await realpath(this.dirFor(taskId));
    const target = resolve(root, relativePath);
    await mkdir(dirname(target), { recursive: true });
    if (!isInside(root, await realpath(dirname(target)))) {
      throw new InvalidInputError(
        `${JSON.stringify(relativePath)} resolves outside the task's artifacts directory`,
      );
    }
    const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
    try {
      await writeFile(temp, content, { encoding: 'utf8', mode: 0o600 });
      await rename(temp, target);
    } catch (error) {
      await rm(temp, { force: true });
      throw error;
    }
  }

  async list(taskId: string): Promise<readonly Pick<ArtifactFile, 'name' | 'exists'>[]> {
    const files = await Promise.all(
      ArtifactNameSchema.options.map((name) => this.read(taskId, name)),
    );
    return files.map(({ name, exists }) => ({ name, exists }));
  }
}
