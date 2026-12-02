import { linkSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";

/**
 * Lets only one payment through the firewall at a time, inside this process and across
 * every Tollgate process that shares the same folder. Without it, parallel requests all see
 * the same untouched budget before any of them is recorded, and collide on the wallet's nonce.
 */
export class SubmitLock {
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly file?: string) {}

  async run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const previous = this.queue;
    let release!: () => void;
    this.queue = new Promise((resolve) => (release = resolve));
    try {
      await previous;
      await this.acquire(signal);
      try {
        return await fn();
      } finally {
        if (this.file && readPid(this.file) === process.pid) rmSync(this.file, { force: true });
      }
    } finally {
      release();
    }
  }

  private async acquire(signal?: AbortSignal): Promise<void> {
    if (!this.file) return;
    for (;;) {
      if (signal?.aborted) throw new Error("Cancelled while another payment was being processed");
      if (tryLink(this.file)) return;
      const owner = readPid(this.file);
      // Our own pid can only be a leftover too (the queue above lets one payment in at a time),
      // for example after a container restart where Tollgate is always pid 1.
      if (owner !== undefined && (owner === process.pid || !isAlive(owner))) {
        removeStale(this.file, owner);
        continue;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

/** Creates the lock with its content already in place, so nobody ever reads a half-written one. */
function tryLink(file: string): boolean {
  const own = `${file}.${process.pid}`;
  writeFileSync(own, String(process.pid));
  try {
    linkSync(own, file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return false;
  } finally {
    rmSync(own, { force: true });
  }
}

/** undefined means there is no lock file (any more). */
function readPid(file: string): number | undefined {
  try {
    return Number(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

/** Moves the lock aside before deleting it. If another process took it over meanwhile, puts it back. */
function removeStale(file: string, owner: number): void {
  const aside = `${file}.stale.${process.pid}`;
  try {
    renameSync(file, aside);
    if (readPid(aside) !== owner) linkSync(aside, file);
  } catch {
    // Someone else was faster. The caller simply tries again.
  } finally {
    rmSync(aside, { force: true });
  }
}

function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
