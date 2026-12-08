// Spaces out requests to each host. Requests to different hosts never wait
// on each other; requests to the same host start at least the configured
// interval apart.
export class HostLimiter {
  private readonly tails = new Map<string, Promise<void>>();
  private readonly lastStart = new Map<string, number>();

  constructor(private readonly minIntervalMs: number) {}

  async wait(hostname: string): Promise<void> {
    if (this.minIntervalMs <= 0) return;
    const previous = this.tails.get(hostname) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.tails.set(hostname, previous.then(() => gate));

    await previous;
    const last = this.lastStart.get(hostname) ?? 0;
    const delay = Math.max(0, last + this.minIntervalMs - Date.now());
    if (delay > 0) {
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
    this.lastStart.set(hostname, Date.now());
    release();
  }
}
