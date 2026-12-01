import { readFileSync, rmSync, writeFileSync } from "node:fs";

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
        if (this.file) rmSync(this.file, { force: true });
      }
    } finally {
      release();
    }
  }

  private async acquire(signal?: AbortSignal): Promise<void> {
    if (!this.file) return;
    for (;;) {
      try {
        writeFileSync(this.file, String(process.pid), { flag: "wx" });
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      // A lock left behind by a process that no longer runs is stale.
      if (!isAlive(Number(readSafe(this.file)))) {
        rmSync(this.file, { force: true });
        continue;
      }
      if (signal?.aborted) throw new Error("Cancelled while another payment was being processed");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

function readSafe(file: string): string {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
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
