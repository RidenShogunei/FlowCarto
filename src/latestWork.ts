export interface WorkRequest<T> {
  item: T;
  force: boolean;
}

export class LatestWork<T> {
  private active?: Promise<void>;
  private waiting?: WorkRequest<T>;

  private readonly run: (request: WorkRequest<T>) => Promise<void>;
  private readonly skip?: (item: T) => void;
  private readonly idle?: () => void;

  constructor(run: (request: WorkRequest<T>) => Promise<void>, skip?: (item: T) => void, idle?: () => void) {
    this.run = run;
    this.skip = skip;
    this.idle = idle;
  }

  get busy() {
    return !!this.active;
  }

  submit(item: T, force = false) {
    const waiting = this.waiting;
    if (waiting && waiting.item !== item) this.skip?.(waiting.item);
    this.waiting = { item, force: force || (!!waiting && waiting.item === item && waiting.force) };
    if (!this.active) this.active = Promise.resolve().then(() => this.drain());
  }

  private async drain() {
    try {
      while (this.waiting) {
        const next = this.waiting;
        this.waiting = undefined;
        await this.run(next);
      }
    } finally {
      this.active = undefined;
      this.idle?.();
    }
  }
}
