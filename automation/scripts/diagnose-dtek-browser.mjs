import { chromium } from 'playwright';
import dtek from '../lib/process-dtek-data.js';
import address from '../lib/process-dtek-address.js';
import { randomAddresses } from '../lib/outage-address.js';
import { openDtekPage } from '../lib/dtek-browser-page.js';
import { tryDtekProxies } from '../lib/dtek-proxies.mjs';

// Read-only probe: no storage, publication, notifications or session export.
const [street, house, ...preferred] = process.argv.slice(2).filter(arg => arg !== '--machine');
const target = street && house ? { street, house } : randomAddresses(1)[0];

async function visit(context, report, needAddress) {
    const page = await context.newPage();
    page.setDefaultTimeout(report.proxy ? 15000 : 45000);
    await openDtekPage(page, report);
    const html = await page.content();
    report.page = {
        title: await page.title(), bytes: Buffer.byteLength(html),
        hasProtectionScript: /_Incapsula_Resource/.test(html),
        hasSchedule: /DisconSchedule\.fact\s*=/.test(html),
        hasCsrf: await page.locator('meta[name="csrf-token"]').count() > 0,
        requestUnsuccessful: /Request unsuccessful/i.test(html),
    };
    if (!report.page.hasSchedule && !report.page.hasCsrf && report.page.hasProtectionScript) {
        throw new Error(`DTEK: protection page (initial HTTP ${report.httpStatus}, ${report.page.bytes} bytes)`);
    }
    try {
        const data = dtek.processData(html);
        report.steps.push({ name: 'schedule', ok: true, data });
    } catch (error) { report.steps.push({ name: 'schedule', ok: false, error: error.message }); }
    if (!needAddress) return;
    try {
        const result = await page.evaluate(async ({ form, accept }) => {
            const csrf = document.querySelector('meta[name="csrf-token"]')?.content;
            if (!csrf) throw new Error('No CSRF token in browser session');
            const response = await fetch('/ua/ajax', {
                method: 'POST', credentials: 'same-origin', signal: AbortSignal.timeout(30000),
                referrer: '/ua/shutdowns',
                headers: { 'X-CSRF-Token': csrf, 'X-Requested-With': 'XMLHttpRequest', Accept: accept },
                body: new URLSearchParams(form),
            });
            if (!response.ok) throw new Error(`Address HTTP ${response.status}`);
            return response.json();
        }, { form: address.streetForm(target.street), accept: address.AJAX_ACCEPT });
        report.steps.push({ name: 'address', ok: true, data: address.processAddressData(result, target.house) });
    } catch (error) { report.steps.push({ name: 'address', ok: false, error: error.message }); }
}

const browser = await chromium.launch({ headless: false });
const report = { checkedAt: new Date().toISOString(), target };
try {
    Object.assign(report, await tryDtekProxies(browser, visit, { preferred }));
} finally {
    await browser.close();
}
console.log(process.argv.includes('--machine')
    ? `DTEK_BROWSER_RESULT=${JSON.stringify(report)}` : JSON.stringify(report, null, 2));
// Machine-mode callers evaluate each source separately, including partial success.
if (!process.argv.includes('--machine') && report.steps.some(step => !step.ok)) process.exitCode = 1;
