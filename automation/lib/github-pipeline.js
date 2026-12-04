const { setTimeout: delay } = require('node:timers/promises');
const { buildDisplayedNotification, sendNotification } = require('./notification-core');
const { selectDisplayedSchedule, previousEmergencySchedule } = require('../../schedule-source');
const { selectGroup } = require('./group-schedule');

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
    const dtekKeys = ['schedule', 'address'];
    async function collectDtek() {
        const direct = dtekKeys.filter(key => loaders[key]);
        await Promise.all(direct.map(key => collectHttp(key, loaders[key])));
        const needed = direct.length ? direct.filter(key => errors[key]) : dtekKeys;
        if (!browser || !needed.length) return;
        let report;
        try {
            report = await browser();
        } catch (error) {
            report = { steps: [{ name: 'browser', error: error.message || 'Browser failed' }] };
        }
        const browserError = report.steps?.find(step => step.name === 'browser')?.error;
        for (const key of needed) {
            const step = report.steps?.find(step => step.name === key);
            if (step?.ok && step.data) {
                data[FILES[key]] = step.data;
                updated.push(key);
                if (httpErrors[key]) recovered.push(key);
                delete errors[key];
            } else {
                const detail = `browser: ${step?.error || browserError || 'No usable data'}`;
                errors[key] = httpErrors[key] ? `${httpErrors[key]}; ${detail}` : detail;
            }
        }
    }
    await Promise.all([collectDtek(), ...Object.entries(loaders)
        .filter(([key]) => !dtekKeys.includes(key))
        .map(([key, load]) => collectHttp(key, load))]);
    // The address and both schedules refresh independently. Re-select even when only the address changed.
    for (const [source, file, groupFile] of [
        ['dtek', FILES.schedule, FILES.address], ['yasno', FILES.yasno, FILES.yasnoGroup],
    ]) {
        const address = data[groupFile];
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
    return { data, errors, updated, httpErrors, recovered };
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
        const address = data[FILES.address] ?? previous.address;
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
