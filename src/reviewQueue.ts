import type { LocalQuestion } from "./businessChanges";

// Compare against the whole round after each save. The diff is sorted for
// display (most recent first), which must not determine service order.
export class ReviewQueue {
  private rows = new Map<string, { hash: string; since: number }>();

  clear() {
    this.rows.clear();
  }

  reconcile(questions: LocalQuestion[]) {
    const current = new Map(questions.map((q) => [q.key, q.hash]));
    for (const [key, old] of this.rows) {
      if (current.get(key) !== old.hash) this.rows.delete(key);
    }
    const since = performance.now();
    for (const q of questions) {
      if (!this.rows.has(q.key)) this.rows.set(q.key, { hash: q.hash, since });
    }
  }

  next(missing: LocalQuestion[], retry: Set<string>) {
    this.reconcile(missing);
    const current = new Map(missing.map((q) => [q.key, q]));
    const fresh: LocalQuestion[] = [],
      omitted: LocalQuestion[] = [];
    for (const key of this.rows.keys()) {
      const q = current.get(key)!;
      (retry.has(q.hash) ? omitted : fresh).push(q);
      if (fresh.length === 6) break;
    }
    const input = fresh.length ? fresh : omitted.slice(0, 6);
    const head = input.length ? this.rows.get(input[0].key) : undefined;
    return { input, queueMs: head ? Math.round(performance.now() - head.since) : 0 };
  }
}
