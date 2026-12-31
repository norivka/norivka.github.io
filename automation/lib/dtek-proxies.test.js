const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseDtekProxies, tryDtekProxies, updateDtekProxyHistory } = require('./dtek-proxies.mjs');

const servers = [1, 2, 3, 4].map(n => `http://88.135.210.${n}:8080`);
const schedule = { name: 'schedule', ok: true, data: { schedules: {} } };
const address = { name: 'address', ok: true, data: { group: 'GPV13.1' } };
const list = (...lines) => async () => new Response(lines.join('\n'));

function fakeBrowser() {
    const opened = [], closed = [];
    return {
        opened, closed,
        async newContext({ proxy, ignoreHTTPSErrors }) {
            assert.notEqual(ignoreHTTPSErrors, true);
            const server = proxy?.server;
            opened.push(server);
            return { close: async () => closed.push(server) };
        },
    };
}

test('ProxyScrape input accepts unique public HTTP IPv4 endpoints only', () => {
    const lines = [
        servers[0], ' ' + servers[0], '', 'http://proxy.example:80', 'http://user@1.2.3.4:80',
        'http://1.2.3.4:0', 'http://1.2.3.4:65536', 'http://1.2.3.4:80/path', 'http://127.1:80',
        'https://1.2.3.4:8080', 'http://999.1.2.3:80', 'http://[::1]:80', 'http://10.0.0.2:80',
        'http://169.254.169.254:80', 'http://127.0.0.1:8080', 'http://172.16.0.1:80',
        'http://192.168.0.1:80', 'http://0.0.0.0:80', 'http://224.0.0.1:80', servers[1],
    ];
    assert.deepEqual(parseDtekProxies(lines.join('\r\n')), servers.slice(0, 2));
});

test('uses a random server from the UA list and stops on complete success', async () => {
    const browser = fakeBrowser();
    const report = await tryDtekProxies(browser, async (_, attempt) => {
        attempt.steps.push(schedule, address);
    }, {
        fetchImpl: async (url, options) => {
            assert.equal(url, 'https://raw.githubusercontent.com/ProxyScrape/free-proxy-list/refs/heads/main/proxies/countries/ua/http/data.txt');
            assert.equal(options.redirect, 'error');
            return new Response(servers.join('\n'));
        },
        random: () => 0.75,
    });
    assert.deepEqual(browser.opened, [servers[3]]);
    assert.deepEqual(browser.closed, browser.opened);
    assert.deepEqual(report.steps, [schedule, address]);
});

test('a working proxy survives a JSON round trip and is tried first even when ProxyScrape is down', async () => {
    const now = new Date('2026-12-31T16:00:00Z');
    const first = await tryDtekProxies(fakeBrowser(), async (_, attempt) => {
        attempt.steps.push(schedule, address);
    }, { fetchImpl: list(servers[1]) });
    const saved = updateDtekProxyHistory([], first.attempts, now);
    assert.deepEqual(saved, [{ proxy: servers[1], lastSuccess: now.toISOString(), failures: 0 }]);
    const restored = updateDtekProxyHistory(JSON.parse(JSON.stringify(saved)), [], new Date('2026-12-31T16:06:00Z'));
    const browser = fakeBrowser();
    await tryDtekProxies(browser, async (_, attempt) => {
        attempt.steps.push(schedule, address);
    }, { preferred: restored.map(entry => entry.proxy), fetchImpl: async () => { throw new Error('timeout'); } });
    assert.deepEqual(browser.opened, [servers[1]]);
});

test('two saved proxies precede one random distinct proxy and the direct fallback', async () => {
    const browser = fakeBrowser();
    await tryDtekProxies(browser, async () => { throw new Error('offline'); }, {
        preferred: ['http://127.0.0.1:80', servers[2], servers[2], servers[1], servers[0]],
        fetchImpl: list(servers[1], servers[0], servers[3]), random: () => 0.99,
    });
    assert.deepEqual(browser.opened, [servers[2], servers[1], servers[3], undefined]);
});

test('one saved proxy leaves two random slots without repeating a listed proxy', async () => {
    const browser = fakeBrowser();
    await tryDtekProxies(browser, async () => { throw new Error('offline'); }, {
        preferred: [servers[1]], fetchImpl: list(...servers), random: () => 0,
    });
    assert.deepEqual(browser.opened, [servers[1], servers[0], servers[2], undefined]);
});

test('only a full success on the same proxy counts, even when both feeds were collected', () => {
    assert.deepEqual(updateDtekProxyHistory([], [
        { proxy: servers[0], steps: [schedule, { name: 'address', ok: false }] },
        { proxy: servers[1], steps: [{ name: 'schedule', ok: false }, address] },
        { proxy: null, steps: [schedule, address] },
    ]), []);
});

test('success resets consecutive failures, skipped routes are unchanged and three failures remove a proxy', () => {
    const proxy = servers[0];
    const good = { proxy, steps: [schedule, address] };
    const failed = { proxy, steps: [{ name: 'browser', ok: false }] };
    const partial = { proxy, steps: [schedule, { name: 'address', ok: false }] };
    const saved = updateDtekProxyHistory([], [good, failed, partial]);
    assert.equal(saved[0].failures, 2);
    assert.deepEqual(updateDtekProxyHistory(saved, [{ proxy, steps: [schedule] }, { ...failed, proxy: servers[1] }]), saved);
    assert.equal(updateDtekProxyHistory(saved, [good])[0].failures, 0);
    assert.deepEqual(updateDtekProxyHistory(saved, [failed]), []);
    assert.equal(saved[0].failures, 2);
});

test('history keeps the ten latest distinct successes and expires them after 24 hours', () => {
    const now = new Date('2026-12-31T16:00:00Z');
    const entries = Array.from({ length: 12 }, (_, i) => ({
        proxy: `http://88.135.210.${i + 1}:8080`, lastSuccess: new Date(now - i * 1000).toISOString(), failures: 0,
    }));
    const history = updateDtekProxyHistory([...entries].reverse().concat(entries[0]), [], now);
    assert.deepEqual(history, entries.slice(0, 10));
    assert.deepEqual(updateDtekProxyHistory(history, [], new Date('2027-01-01T16:00:00Z')), [entries[0]]);
    assert.deepEqual(updateDtekProxyHistory(history, [], new Date('2027-01-01T16:00:00.001Z')), []);
});

test('invalid stored records are discarded and only proxy metadata survives', () => {
    const entry = { proxy: servers[0], lastSuccess: new Date().toISOString(), failures: 0 };
    assert.deepEqual(updateDtekProxyHistory({}), []);
    assert.deepEqual(updateDtekProxyHistory([
        null, { ...entry, proxy: 'http://127.0.0.1:80' }, { ...entry, proxy: 'http://user:pass@1.2.3.4:80' },
        { ...entry, proxy: servers[1], failures: -1 }, { ...entry, proxy: servers[2], lastSuccess: 'invalid' },
        { ...entry, proxy: servers[3], failures: 3 }, { ...entry, extra: 'ignored' },
    ]), [entry]);
});

test('tries up to three distinct proxies, closes each context and falls back directly', async () => {
    const browser = fakeBrowser();
    const report = await tryDtekProxies(browser, async (_, attempt) => {
        assert.equal(browser.closed.length, browser.opened.length - 1);
        if (attempt.proxy) throw new Error('HTTP 403');
        attempt.steps.push(schedule, address);
    }, { fetchImpl: list(servers[0], ...servers), random: () => 0 });
    assert.deepEqual(browser.opened, [...servers.slice(0, 3), undefined]);
    assert.deepEqual(browser.closed, browser.opened);
    assert.deepEqual(report.steps, [schedule, address]);
    assert.equal(report.attempts.length, 4);
});

test('direct fallback works with unavailable, empty, untrusted or oversized lists', async () => {
    for (const fetchImpl of [
        async () => { throw new Error('timeout'); }, async () => new Response(null, { status: 503 }),
        list(), list('http://127.0.0.1:80'), list(servers[0], 'x'.repeat(65536)),
    ]) {
        const browser = fakeBrowser();
        const report = await tryDtekProxies(browser, async (_, attempt) => {
            attempt.steps.push(schedule, address);
        }, { fetchImpl });
        assert.deepEqual(browser.opened, [undefined]);
        assert.ok(report.listError);
        assert.deepEqual(report.steps, [schedule, address]);
    }
});

test('preserves a parsed schedule when only the next session resolves the address', async () => {
    const report = await tryDtekProxies(fakeBrowser(), async (_, attempt) => {
        if (attempt.proxy) attempt.steps.push(schedule, { name: 'address', ok: false, error: 'HTTP 403' });
        else attempt.steps.push({ name: 'schedule', ok: false }, address);
    }, { fetchImpl: list(servers[0]) });
    assert.deepEqual(report.steps, [schedule, address]);
});

test('does not repeat a successful address lookup or discard it on direct failure', async () => {
    const report = await tryDtekProxies(fakeBrowser(), async (_, attempt, needAddress) => {
        if (attempt.proxy) attempt.steps.push({ name: 'schedule', ok: false }, address);
        else if (needAddress) attempt.steps.push({ name: 'address', ok: false });
        else throw new Error('Failed to load');
    }, { fetchImpl: list(servers[0]) });
    assert.deepEqual(report.steps, [{ name: 'schedule', ok: false }, address]);
    assert.equal(report.attempts[1].steps[0].name, 'browser');
});

test('returns a browser failure to the pipeline if all routes fail', async () => {
    const report = await tryDtekProxies(fakeBrowser(), async () => {
        throw new Error('DTEK unavailable');
    }, { fetchImpl: list(servers[0]) });
    assert.deepEqual(report.steps, [{ name: 'browser', ok: false, error: 'DTEK unavailable' }]);
});

test('a stalled proxy is closed before the direct session starts', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const browser = fakeBrowser();
    const report = await tryDtekProxies(browser, async (context, attempt) => {
        if (!attempt.proxy) {
            attempt.steps.push(schedule, address);
            return;
        }
        await new Promise((_, reject) => {
            const close = context.close;
            context.close = async () => {
                await close();
                reject(new Error('Page closed'));
            };
            t.mock.timers.tick(25000);
        });
    }, { fetchImpl: list(servers[0]) });
    assert.equal(report.attempts[0].timedOut, true);
    assert.deepEqual(browser.closed, [servers[0], undefined]);
    assert.deepEqual(report.steps, [schedule, address]);
});
