const { setTimeout: delay } = require('node:timers/promises');
const { buildDisplayedNotification, sendNotification } = require('./notification-core');
const { selectDisplayedSchedule, previousEmergencySchedule } = require('../../schedule-source');
const { selectGroup } = require('./group-schedule');
const { randomAddresses } = require('./outage-address');

const FILES = { schedule: 'dtek-outages.json', address: 'dtek-address.json', yasno: 'outages.json', yasnoGroup: 'yasno-group.json' };

// A partial upstream outage is degraded service, not a failed publication.
function collectionFailed(run) {
    return run.updated.length === 0 && Object.keys(run.errors).length > 0;
}

function reportSourceErrors(errors) {
    for (const [source, message] of Object.entries(errors)) {
        // Escape workflow command data from untrusted upstream error messages.
        const detail = `${source}: ${message}`.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
        console.warn(`::warning::${detail}`);
    }
}

function retainEmergencyIntervals(dtek, yasno, oldDtek, oldYasno) {
    const retained = previousEmergencySchedule(dtek, yasno, [
        { source: 'dtek', schedule: oldDtek }, { source: 'yasno', schedule: oldYasno }, oldYasno?.previousSchedule,
    ], new Date(yasno.lastUpdate));
    if (retained) return { ...yasno, previousSchedule: retained };
    if (!yasno.previousSchedule) return yasno;
    const { previousSchedule, ...current } = yasno;
    return current;
}

async function collectData(previous, loaders, { sleep = delay, browser } = {}) {
    const data = { ...previous };
    const errors = {};
    const httpErrors = {};
    const updated = [];
    const recovered = [];
    const attempts = [];
    const directDtek = loaders.schedule || loaders.address;
    const browserOnly = browser && !directDtek;
    async function collectHttp(key, load) {
        for (let attempt = 0; attempt < 3; attempt++) {
            try {
                data[FILES[key]] = await load();
                updated.push(key);
                return;
            } catch (error) {
                if (attempt === 2) {
                    httpErrors[key] = error instanceof Error ? error.message : 'Source fetch failed';
                    errors[key] = httpErrors[key];
                } else await sleep(2000 * (attempt + 1));
            }
        }
    }
    async function readBrowser(target) {
        try {
            const { steps } = await browser(target);
            return Object.fromEntries(steps.map(step => [step.name, step]));
        } catch (error) {
            return { browser: { error: error.message || 'Browser failed' } };
        }
    }
    function saveSchedule(report) {
        if (updated.includes('schedule')) return;
        if (report.schedule?.ok && report.schedule.data) {
            data[FILES.schedule] = report.schedule.data;
            updated.push('schedule');
            if (httpErrors.schedule) recovered.push('schedule');
            delete errors.schedule;
        } else {
            const detail = `browser: ${report.schedule?.error || report.browser?.error || 'No usable data'}`;
            errors.schedule = httpErrors.schedule ? `${httpErrors.schedule}; ${detail}` : detail;
        }
    }
    async function addressAttempt(target, useBrowser) {
        attempts.push(target);
        const pair = {};
        const failures = {};
        async function lookup(key, load) {
            if (!load) return;
            try { pair[key] = await load(target); }
            catch (error) { failures[key] = error instanceof Error ? error.message : 'Address lookup failed'; }
        }
        const [report] = await Promise.all([
            useBrowser ? readBrowser(target) : lookup('address', loaders.address),
            lookup('yasnoGroup', loaders.yasnoGroup),
        ]);
        if (report) {
            saveSchedule(report);
            if (report.address?.ok && report.address.data) pair.address = report.address.data;
            else failures.address = `browser: ${report.address?.error || report.browser?.error || 'No usable data'}`;
        }
        return { target, pair, failures, count: Object.keys(pair).length, pageFailed: !!report?.browser };
    }
    const targets = randomAddresses(browser && directDtek ? 4 : 3);
    async function collectAddresses() {
        if (!browserOnly && !loaders.address && !loaders.yasnoGroup) return;
        let best;
        for (const target of targets.slice(0, 3)) {
            if (attempts.length) await sleep(2000 * attempts.length);
            const attempt = await addressAttempt(target, browserOnly);
            // Keep one coherent pair even if different providers succeed on different attempts.
            if (!best || attempt.count >= best.count) best = attempt;
            const { address, yasnoGroup } = attempt.failures;
            if (!yasnoGroup && (!address || attempt.pageFailed || (browserOnly && /HTTP 403/.test(address)))) break;
        }
        return best;
    }
    let [chosen] = await Promise.all([
        collectAddresses(),
        loaders.schedule && collectHttp('schedule', loaders.schedule),
        loaders.yasno && collectHttp('yasno', loaders.yasno),
    ]);
    if (browser && directDtek) {
        if (chosen?.failures.address) {
            httpErrors.address = chosen.failures.address;
            const fallback = await addressAttempt(targets[3], true);
            if (fallback.count >= chosen.count) chosen = fallback;
            if (chosen.pair.address) recovered.push('address');
            else if (chosen === fallback) chosen.failures.address = `${httpErrors.address}; ${fallback.failures.address}`;
        } else if (errors.schedule) {
            saveSchedule(await readBrowser(chosen?.target ?? targets[0]));
        }
    }
    for (const [key, value] of Object.entries(chosen?.pair ?? {})) {
        data[FILES[key]] = value;
        updated.push(key);
    }
    for (const [key, message] of Object.entries(chosen?.failures ?? {})) {
        errors[key] = message;
        if (loaders[key]) httpErrors[key] ??= message;
    }
    // Keep failed feeds and their timestamps for monitoring, but don't apply a
    // previous house's group or notice to a newly resolved address.
    for (const [key, other] of [['address', 'yasnoGroup'], ['yasnoGroup', 'address']]) {
        const file = FILES[key];
        if (errors[key] && updated.includes(other) && data[file]) {
            data[file] = { ...data[file], previousAddress: true };
        }
    }
    // The address and both schedules refresh independently. Re-select even when only the address changed.
    for (const [source, file, groupFile] of [
        ['dtek', FILES.schedule, FILES.address], ['yasno', FILES.yasno, FILES.yasnoGroup],
    ]) {
        const address = data[groupFile]?.previousAddress ? null : data[groupFile];
        const schedule = data[file];
        if (schedule?.schedules) {
            data[file] = { ...selectGroup(source, schedule, address?.group ?? null),
                groupCheckedAt: address?.lastUpdate ?? null };
            if (address?.secondGroup) {
                const { group, days, today, lastUpdate } = selectGroup(source, schedule, address.secondGroup);
                data[file].secondLine = { group, days, today, lastUpdate };
            } else delete data[file].secondLine;
        } else if (schedule && address && Object.hasOwn(address, 'group')) {
            // A pre-migration file cannot identify which group's intervals it contains.
            data[file] = { ...schedule, days: [], group: null, ...(source === 'yasno' ? { today: null } : {}) };
        }
    }
    const yasno = data[FILES.yasno];
    if (yasno) {
        const oldYasno = previous[FILES.yasno];
        const dtek = data[FILES.schedule];
        const oldDtek = previous[FILES.schedule];
        data[FILES.yasno] = retainEmergencyIntervals(dtek, yasno, oldDtek, oldYasno);
        if (yasno.secondLine) {
            data[FILES.yasno].secondLine = retainEmergencyIntervals(dtek?.secondLine, yasno.secondLine,
                oldDtek?.secondLine, oldYasno?.secondLine);
        }
    }
    return { data, errors, updated, httpErrors, recovered, target: chosen?.target, attempts };
}

async function waitForPublication(data, siteUrl, {
    // deploy-pages itself may wait ten minutes; allow setup/propagation as well.
    fetchImpl = fetch, sleep = delay, clock = Date.now, timeoutMs = 11 * 60 * 1000, intervalMs = 10000,
} = {}) {
    const deadline = clock() + timeoutMs;
    while (clock() < deadline) {
        try {
            const matches = await Promise.all(Object.entries(data).map(async ([file, expected]) => {
                const url = new URL(`data/${file}`, siteUrl);
                url.searchParams.set('t', String(clock()));
                const response = await fetchImpl(url, { cache: 'no-store', signal: AbortSignal.timeout(15000) });
                // Include lastUpdate: the user must see this specific published fetch.
                return response.ok && JSON.stringify(await response.json()) === JSON.stringify(expected);
            }));
            if (matches.every(Boolean)) return;
        } catch { /* A Pages rollout can temporarily serve old or missing files. */ }
        const remaining = deadline - clock();
        if (remaining > 0) await sleep(Math.min(intervalMs, remaining));
    }
    throw new Error('GitHub Pages has not published the fetched data; push remains pending');
}

async function notifySources({ data, updated, states, config, apiKey, acknowledge,
    send = sendNotification, wait = waitForPublication, now }) {
    await wait(data, config.siteUrl);
    if (!updated.length) return {};
    const dtek = data[FILES.schedule];
    const yasno = data[FILES.yasno];
    const displayed = selectDisplayedSchedule(dtek, yasno);
    try {
        // The existing DTEK state records what subscribers have already been told.
        const previous = states.dtek;
        if (!previous?.revision) throw new Error('Missing migrated notification state');
        const saved = data[FILES.address];
        const address = saved?.previousAddress ? previous.address : saved ?? previous.address;
        if (!displayed.source && !data[FILES.address]) throw new Error('Source data incomplete');
        const notification = buildDisplayedNotification(previous, displayed, config, address, now);
        if (!notification) return {};
        if (notification.payload) {
            if (!apiKey) throw new Error('OneSignal secret is missing');
            const result = await send(notification.payload, apiKey, { expiresAt: notification.expiresAt });
            if (!result?.delivered) throw new Error('OneSignal did not accept notification');
            console.log(`Push accepted; id=${result.id}`);
        }
        await acknowledge('dtek', notification.state);
        return {};
    } catch (error) {
        return { [displayed.source ?? 'dtek']: error instanceof Error ? error.message : 'Notification failed' };
    }
}

module.exports = { FILES, collectData, collectionFailed, reportSourceErrors, waitForPublication, notifySources };
