export class ServiceScheduler {
  constructor({ store, run, now = () => new Date(), intervalMs = 30_000, reportError = console.error } = {}) {
    this.store = store;
    this.run = run;
    this.now = now;
    this.intervalMs = intervalMs;
    this.reportError = reportError;
    this.timer = null;
    this.running = false;
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.#wake(), this.intervalMs);
    this.timer.unref?.();
    this.#wake();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async tick() {
    if (this.running) return;
    this.running = true;
    try {
      const state = await this.store.read();
      const now = this.now();
      const due = (state.settings?.serviceSchedules ?? [])
        .filter((schedule) => schedule.enabled && Date.parse(schedule.nextRunAt) <= now.getTime())
        .sort((left, right) => Date.parse(left.nextRunAt) - Date.parse(right.nextRunAt));
      for (const schedule of due) await this.#runOne(schedule, now);
    } finally {
      this.running = false;
    }
  }

  // No caller awaits a timer tick, so an unhandled storage error would end the process.
  #wake() {
    this.tick().catch((error) => {
      // JSON parser messages can quote stored observations; report only the error kind.
      const kind = error?.code ?? error?.name ?? "unknown error";
      this.reportError(`Unable to read or update service schedules (${kind}). Check the data directory; schedules are checked again in ${this.intervalMs / 1_000} seconds.`);
    });
  }

  async #runOne(schedule, now) {
    const nextRunAt = new Date(now.getTime() + schedule.intervalMinutes * 60_000).toISOString();
    await this.store.updateServiceScheduleRuntime(schedule.id, {
      lastRunAt: now.toISOString(),
      nextRunAt,
      lastStatus: "running",
      lastError: null,
    });
    // Saved outside the try block so that a storage error is not recorded as a failed scan.
    await this.store.updateServiceScheduleRuntime(schedule.id, await this.#outcome(schedule));
  }

  async #outcome(schedule) {
    try {
      await this.run(schedule);
      return { lastStatus: "completed", lastError: null };
    } catch (error) {
      if (error?.code === "SCAN_CANCELLED") return { lastStatus: "cancelled", lastError: null };
      return {
        lastStatus: error?.code === "SCAN_ACTIVE" ? "skipped" : "failed",
        lastError: String(error?.message ?? error).slice(0, 500),
      };
    }
  }
}
