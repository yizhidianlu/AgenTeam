/** A snapshot invalidates every previous stream. Only the pull is debounced. */
export class Gate {
  clear = false;
  blocked = false;
  private due = Infinity;
  private requests: number[] = [];
  private barrier = 0;
  constructor(public seq = 0) {}
  event(seq: number, now: number) {
    if (seq <= this.seq) return false;
    if (!this.clear && seq === this.seq + 1) {
      this.seq = seq;
      return true;
    }
    this.barrier = Math.max(seq, this.barrier);
    this.invalidate(now);
    return false;
  }
  invalidate(now: number) {
    this.clear = true;
    this.due = Math.min(this.due, now + 500);
  }
  get next() {
    return this.due;
  }
  take(now: number) {
    if (now < this.due) return false;
    this.requests = this.requests.filter((t) => now - t < 60000);
    this.blocked = this.requests.length >= 15;
    if (this.blocked) {
      this.due = this.requests[0] + 60000;
      return false;
    }
    this.requests.push(now);
    return true;
  }
  retry(now: number, delay = 500) {
    this.due = Math.max(now + delay, this.blocked ? this.due : 0);
  }
  finish(seq: number) {
    if (seq < this.barrier || seq < this.seq) return false;
    this.seq = seq;
    this.clear = false;
    this.due = Infinity;
    this.barrier = 0;
    return true;
  }
}
