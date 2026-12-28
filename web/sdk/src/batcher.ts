export interface BatcherOptions<T> {
  maxItems: number;
  intervalMs: number;
  flush: (items: T[]) => void | Promise<void>;
}

/** Collects items and flushes when full or after `intervalMs`. */
export class Batcher<T> {
  private buf: T[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly opts: BatcherOptions<T>) {}

  get size(): number {
    return this.buf.length;
  }

  add(item: T): void {
    this.buf.push(item);
    if (this.buf.length >= this.opts.maxItems) {
      void this.flush();
    } else if (!this.timer) {
      this.timer = setTimeout(() => void this.flush(), this.opts.intervalMs);
    }
  }

  flush(): void | Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.buf.length === 0) return;
    const items = this.buf;
    this.buf = [];
    return this.opts.flush(items);
  }

  /** Take what is buffered without flushing (used on unload). */
  drain(): T[] {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    const items = this.buf;
    this.buf = [];
    return items;
  }
}

/** Split items so each group's JSON stays under `maxBytes` (a single oversize item gets its own group). */
export function splitBySize<T>(items: T[], maxBytes: number): T[][] {
  const groups: T[][] = [];
  let cur: T[] = [];
  let size = 0;
  for (const item of items) {
    const n = JSON.stringify(item).length + 1;
    if (cur.length > 0 && size + n > maxBytes) {
      groups.push(cur);
      cur = [];
      size = 0;
    }
    cur.push(item);
    size += n;
  }
  if (cur.length > 0) groups.push(cur);
  return groups;
}
