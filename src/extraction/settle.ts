import type { Page } from 'playwright';
import { SETTLE_SCRIPT } from '../browser/scripts';

/** Wait for network quiet + spinners gone (all soft: never throws). */
export async function settle(page: Page, extraMs = 0, networkTimeout = 8000): Promise<void> {
  await page.waitForLoadState('networkidle', { timeout: networkTimeout }).catch(() => undefined);
  await page.waitForFunction(`(${SETTLE_SCRIPT})()`, undefined, { timeout: 5000 }).catch(() => undefined);
  if (extraMs > 0) await page.waitForTimeout(extraMs).catch(() => undefined);
}
