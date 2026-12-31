import { BlockList, isIPv4 } from 'node:net';
import { readBody } from '../src/providers.ts';

const LIST_URL = 'https://raw.githubusercontent.com/ProxyScrape/free-proxy-list/refs/heads/main/proxies/countries/ua/http/data.txt';

// The public list must never direct the runner to local or reserved networks.
const reserved = new BlockList();
for (const [address, prefix] of [
    ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
    ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
    ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
    ['203.0.113.0', 24], ['224.0.0.0', 3],
]) reserved.addSubnet(address, prefix);

export function parseDtekProxies(text) {
    const servers = new Set();
    for (const line of text.split('\n')) {
        const match = /^http:\/\/([\d.]+):([1-9]\d{0,4})$/.exec(line.trim());
        if (!match || !isIPv4(match[1]) || reserved.check(match[1]) || Number(match[2]) > 65535) continue;
        servers.add(match[0]);
    }
    return [...servers];
}

async function loadProxies(fetchImpl) {
    const response = await fetchImpl(LIST_URL, { signal: AbortSignal.timeout(8000), redirect: 'error' });
    if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`ProxyScrape HTTP ${response.status}`);
    }
    const servers = parseDtekProxies(await readBody(response, 65536));
    if (!servers.length) throw new Error('ProxyScrape returned no usable proxies');
    return servers;
}

// Each attempt has a fresh cookie jar. Keep validated feeds across attempts for the same target.
export async function tryDtekProxies(browser, visit, { fetchImpl = fetch, random = Math.random } = {}) {
    const attempts = [];
    const steps = new Map();
    let servers = [];
    let listError;
    try { servers = await loadProxies(fetchImpl); }
    catch (error) { listError = error.message; }

    const routes = [];
    while (servers.length && routes.length < 3) {
        routes.push(servers.splice(Math.floor(random() * servers.length), 1)[0]);
    }
    routes.push(null); // Direct fallback, also used when the list is unavailable.

    let last;
    for (const server of routes) {
        const attempt = { proxy: server, steps: [] };
        let context, timer, closing;
        try {
            context = await browser.newContext({
                locale: 'uk-UA', timezoneId: 'Europe/Kyiv',
                proxy: server ? { server } : undefined,
            });
            // Leave room for the direct request within the 150 s subprocess limit.
            timer = setTimeout(() => {
                attempt.timedOut = true;
                closing = context.close().catch(() => {});
            }, server ? 25000 : 50000);
            await visit(context, attempt, !steps.get('address')?.ok);
        } catch (error) {
            attempt.steps.push({ name: 'browser', ok: false,
                error: attempt.timedOut ? 'DTEK session timed out' : error.message });
        } finally {
            clearTimeout(timer);
            await (closing ?? context?.close());
        }
        for (const step of attempt.steps) {
            if (step.name !== 'browser' && !steps.get(step.name)?.ok) steps.set(step.name, step);
        }
        attempts.push({ proxy: server, httpStatus: attempt.httpStatus, timedOut: attempt.timedOut,
            steps: attempt.steps.map(({ name, ok, error }) => ({ name, ok, error: error?.split('\n')[0] })) });
        last = attempt;
        if (steps.get('schedule')?.ok && steps.get('address')?.ok) break;
    }
    return { ...last, listError, attempts, steps: steps.size ? [...steps.values()] : last.steps };
}
