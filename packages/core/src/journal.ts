import { mkdir, open, rm, stat } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { dirname } from "node:path";

import type { InteractionDraft } from "./drafts.js";
import { readCassette, writeCassette } from "./io.js";
import { recordInteraction, type RecordOptions } from "./record.js";
import type { RedactionRule } from "./redact.js";
import type { Cassette } from "./schema.js";

/**
 * One place that appends interaction frames.
 *
 * LLM and MCP proxies each used to rewrite `cassettePath` from their own
 * in-memory cassette, so a second write dropped the other proxy's frames.
 * Pass the same sink to both and seq stays in commit order.
 */
export interface CassetteSink {
  getCassette(): Cassette;
  append(draft: InteractionDraft, options?: RecordOptions): Cassette | Promise<Cassette>;
  flush(): Promise<void>;
  /** Re-read a shared file after another process may have appended. */
  reload(): Promise<Cassette>;
}

export interface CassetteJournalOptions {
  cassette: Cassette;
  /** Persist after every append. Omit to keep the cassette in memory. */
  path?: string;
  rules?: readonly RedactionRule[];
  /**
   * Reload the file under an exclusive lock before each append.
   * Required when another process (the fetch preload) records into the same file.
   */
  sharedFile?: boolean;
}

/**
 * Serializes appends onto one cassette.
 * In-process callers share one instance. Cross-process callers open their own
 * instance with `sharedFile` so each append re-reads the file under a lock.
 */
export class CassetteJournal implements CassetteSink {
  private cassette: Cassette;
  private tail: Promise<void> = Promise.resolve();
  private readonly path: string | undefined;
  private readonly rules: readonly RedactionRule[] | undefined;
  private readonly sharedFile: boolean;

  private constructor(cassette: Cassette, options: CassetteJournalOptions) {
    this.cassette = cassette;
    this.path = options.path;
    this.rules = options.rules;
    this.sharedFile = options.sharedFile === true;
  }

  static async create(options: CassetteJournalOptions): Promise<CassetteJournal> {
    let cassette = options.cassette;
    if (options.path !== undefined && options.sharedFile === true) {
      const existing = await readOptional(options.path);
      if (existing !== undefined) {
        cassette = existing;
      } else {
        await mkdir(dirname(options.path), { recursive: true });
        await writeCassette(options.path, cassette);
      }
    }
    return new CassetteJournal(cassette, options);
  }

  getCassette(): Cassette {
    return this.cassette;
  }

  append(draft: InteractionDraft, options?: RecordOptions): Promise<Cassette> {
    const run = this.tail.then(() => this.appendLocked(draft, options));
    this.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  flush(): Promise<void> {
    return this.tail;
  }

  async reload(): Promise<Cassette> {
    await this.flush();
    if (this.path === undefined) {
      return this.cassette;
    }
    if (this.sharedFile) {
      return this.exclusive(async () => {
        const loaded = await withFileLock(lockPath(this.path as string), () => readOptional(this.path as string));
        if (loaded !== undefined) {
          this.cassette = loaded;
        }
        return this.cassette;
      });
    }
    return this.cassette;
  }

  private async appendLocked(draft: InteractionDraft, options?: RecordOptions): Promise<Cassette> {
    const rules = options?.rules ?? this.rules;
    const write = async (): Promise<Cassette> => {
      if (this.sharedFile && this.path !== undefined) {
        const existing = await readOptional(this.path);
        if (existing !== undefined) {
          this.cassette = existing;
        }
      }
      this.cassette = recordInteraction(this.cassette, draft, rules !== undefined ? { rules } : {});
      if (this.path !== undefined) {
        await mkdir(dirname(this.path), { recursive: true });
        await writeCassette(this.path, this.cassette);
      }
      return this.cassette;
    };
    if (this.sharedFile && this.path !== undefined) {
      return withFileLock(lockPath(this.path), write);
    }
    return write();
  }

  private async exclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = this.tail.then(task, task);
    this.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}

async function readOptional(path: string): Promise<Cassette | undefined> {
  try {
    return await readCassette(path);
  } catch (error) {
    if (isNotFound(error)) {
      return undefined;
    }
    throw error;
  }
}

function lockPath(path: string): string {
  return `${path}.lock`;
}

async function withFileLock<T>(path: string, task: () => Promise<T>): Promise<T> {
  const handle = await acquireLock(path);
  try {
    return await task();
  } finally {
    await handle.close();
    await rm(path, { force: true });
  }
}

async function acquireLock(path: string): Promise<FileHandle> {
  const started = Date.now();
  for (;;) {
    try {
      return await open(path, "wx");
    } catch (error) {
      if (!isCode(error, "EEXIST")) {
        throw error;
      }
      if (Date.now() - started > 10_000) {
        const info = await stat(path).catch(() => undefined);
        if (info !== undefined && Date.now() - info.mtimeMs > 10_000) {
          await rm(path, { force: true });
          continue;
        }
        throw new Error(`Timed out waiting for cassette lock ${path}`);
      }
      await delay(5);
    }
  }
}

function isNotFound(error: unknown): boolean {
  return isCode(error, "ENOENT");
}

function isCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
