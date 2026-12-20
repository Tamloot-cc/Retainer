import type { BrowserContext } from '@playwright/test';

export type InitialView = 'simple' | 'off' | 'developer' | 'agent' | null;

/**
 * The existing advanced walkthroughs select Standard in each new shell scope.
 * The browser applies that choice once, when it knows the actual scope, and
 * subsequent app writes persist normally. Default/persistence tests use null
 * to exercise unmodified browser storage.
 */
const configured = new WeakSet<BrowserContext>();

export async function selectInitialView(context: BrowserContext, level: InitialView) {
  if (level === null || configured.has(context)) return;
  configured.add(context);
  await context.addInitScript((level) => {
    const read = Storage.prototype.getItem;
    Storage.prototype.getItem = function (key) {
      const value = read.call(this, key);
      if (value !== null || this !== localStorage || !key.startsWith('retainer:view-level:v2:'))
        return value;
      this.setItem(key, level);
      return level;
    };
  }, level);
}
