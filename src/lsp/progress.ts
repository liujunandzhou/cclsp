import { logger } from '../logger.js';

type ProgressToken = string | number;

export interface ProgressParams {
  token: ProgressToken;
  value?: {
    kind?: 'begin' | 'report' | 'end';
    title?: string;
    message?: string;
    percentage?: number;
  };
}

/**
 * Tracks LSP `$/progress` work-done notifications (e.g. rust-analyzer Cargo indexing,
 * gopls package loading) so queries can wait for background indexing instead of
 * returning premature empty results.
 */
export class ProgressTracker {
  private readonly activeTokens = new Map<ProgressToken, string>();
  private readonly waiters: Array<() => void> = [];
  private settleTimer: NodeJS.Timeout | undefined;
  private readonly settleMs: number;

  constructor(settleMs = 250) {
    this.settleMs = settleMs;
  }

  /**
   * Called on `window/workDoneProgress/create`.
   */
  registerToken(token: ProgressToken): void {
    if (!this.activeTokens.has(token)) {
      this.activeTokens.set(token, 'initializing');
      this.clearSettleTimer();
    }
  }

  /**
   * Called on `$/progress` notification.
   */
  handleProgress(params: ProgressParams): void {
    if (!params || params.token === undefined || !params.value?.kind) return;
    const { token, value } = params;

    if (value.kind === 'begin') {
      const title = value.title || String(token);
      this.activeTokens.set(token, title);
      this.clearSettleTimer();
      logger.debug(`[Progress] begin (${token}): ${title}\n`);
    } else if (value.kind === 'report') {
      if (!this.activeTokens.has(token)) {
        this.activeTokens.set(token, value.message || String(token));
      }
      this.clearSettleTimer();
    } else if (value.kind === 'end') {
      const title = this.activeTokens.get(token) ?? String(token);
      this.activeTokens.delete(token);
      logger.debug(`[Progress] end (${token}): ${title} (remaining: ${this.activeTokens.size})\n`);
      if (this.activeTokens.size === 0) {
        this.scheduleNotifyWaiters();
      }
    }
  }

  isBusy(): boolean {
    return this.activeTokens.size > 0;
  }

  getActiveTitles(): string[] {
    return Array.from(this.activeTokens.values());
  }

  /**
   * Wait until all active progress tokens complete (plus a brief settle window
   * in case the server chains sequential progress phases), or until `maxWaitMs`.
   * Returns true if server became idle before timeout.
   */
  waitUntilIdle(maxWaitMs = 15000): Promise<boolean> {
    if (this.activeTokens.size === 0) {
      return Promise.resolve(true);
    }

    return new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (idle: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const idx = this.waiters.indexOf(onIdle);
        if (idx !== -1) this.waiters.splice(idx, 1);
        resolve(idle);
      };

      const onIdle = () => done(true);
      const timer = setTimeout(() => done(this.activeTokens.size === 0), maxWaitMs);
      this.waiters.push(onIdle);
    });
  }

  /**
   * Clear all tracked progress (e.g. on server exit) and unblock waiters.
   */
  reset(): void {
    this.activeTokens.clear();
    this.clearSettleTimer();
    const callbacks = this.waiters.splice(0);
    for (const cb of callbacks) cb();
  }

  private clearSettleTimer(): void {
    if (this.settleTimer) {
      clearTimeout(this.settleTimer);
      this.settleTimer = undefined;
    }
  }

  private scheduleNotifyWaiters(): void {
    this.clearSettleTimer();
    if (this.settleMs <= 0) {
      if (this.activeTokens.size === 0) {
        const callbacks = this.waiters.splice(0);
        for (const cb of callbacks) cb();
      }
      return;
    }
    this.settleTimer = setTimeout(() => {
      this.settleTimer = undefined;
      if (this.activeTokens.size === 0) {
        const callbacks = this.waiters.splice(0);
        for (const cb of callbacks) cb();
      }
    }, this.settleMs);
  }
}
