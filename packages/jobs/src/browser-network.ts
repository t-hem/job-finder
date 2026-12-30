import type { Page } from "puppeteer-core";
import { assertImportableUrl } from "./net.js";

/** Check redirects and subresources before sending them, not after navigation: refuses
 * schemes other than http(s) and page-local ones, and names that resolve privately. This is a
 * first check only; the guarded proxy (browser-proxy.ts) is what the connection itself goes
 * through, so a second, different DNS answer cannot get past it.
 * Private fixture access is controlled solely by the service's bootstrap setting.
 */
export async function guardBrowserRequests(page: Page, allowPrivate: boolean): Promise<void> {
  if (allowPrivate) return;
  await page.setRequestInterception(true);
  page.on("request", request => {
    void (async () => {
      try {
        const url = request.url();
        if (!/^(data|blob|about):/.test(url)) {
          if (!/^https?:/i.test(url)) throw new Error("scheme not permitted");
          await assertImportableUrl(url, { allowPrivate: false });
        }
        if (!request.isInterceptResolutionHandled()) await request.continue();
      } catch {
        if (!request.isInterceptResolutionHandled()) await request.abort("blockedbyclient").catch(() => undefined);
      }
    })();
  });
}
