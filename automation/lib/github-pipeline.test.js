const { test } = require('node:test');
const assert = require('node:assert/strict');
const { collectData, collectionFailed, waitForPublication, notifySources } = require('./github-pipeline');
const { processAddressData } = require('./process-dtek-address');
const { processYasnoData } = require('./process-data');
const { processData } = require('./process-dtek-data');
const config = require('../push-config.json');
const empty = { days: [], lastUpdate: '2026-11-05T00:00:00Z' };
const address = { sub_type: '', start_date: '', end_date: '', lastUpdate: empty.lastUpdate };
const initial = { groups: {}, days: [], address, revision: 'initial', addressNotificationVersion: 1 };

test('samples all 150 street and house pairs without repeating even with the same random draw', () => {
    const { randomAddresses } = require('./outage-address');
    const targets = randomAddresses(150, () => 0);
    const streets = ['вул. Центральна', 'вул. Захисників України', 'вул. Передова', 'вул. Калинівка', 'вул. Набережна'];
    assert.deepEqual(targets, streets.flatMap(street =>
        Array.from({ length: 30 }, (_, index) => ({ street, house: String(index + 1) }))));
    assert.deepEqual(randomAddresses(1, () => 0.99999), [{ street: 'вул. Набережна', house: '30' }]);
    assert.throws(() => randomAddresses(151), RangeError);
});

test('each retry gives DTEK and Yasno the same new address while retaining successful schedules', async () => {
    const dtek = [];
    const yasno = [];
    let schedules = 0;
    const result = await collectData({}, {
        yasno: () => { schedules++; return empty; },
        yasnoGroup: target => {
            yasno.push(target);
            if (yasno.length === 1) throw new Error('missing Yasno house');
            return { group: String(yasno.length) };
        },
    }, {
        sleep: async () => {},
        browser: async target => {
            dtek.push(target);
            return { steps: [
                { name: 'schedule', ok: true, data: empty },
                dtek.length === 2 ? { name: 'address', ok: false, error: 'missing DTEK house' }
                    : { name: 'address', ok: true, data: { ...address, group: 'GPV' + dtek.length } },
            ] };
        },
    });
    assert.equal(schedules, 1);
    assert.equal(dtek.length, 3);
    assert.equal(new Set(dtek.map(target => JSON.stringify(target))).size, 3);
    assert.deepEqual(dtek, yasno);
    assert.deepEqual(result.attempts, dtek);
    assert.deepEqual(result.target, dtek[2]);
    assert.deepEqual(result.errors, {});
    assert.equal(result.data['yasno-group.json'].group, '3');
    assert.equal(result.data['dtek-address.json'].group, 'GPV3');
    assert.deepEqual(result.updated.sort(), ['address', 'schedule', 'yasno', 'yasnoGroup']);
});

test('exhausted retries never combine address results from different attempts', async () => {
    const seen = [];
    const result = await collectData({}, {
        address: target => {
            seen.push(target);
            if (seen.length !== 1) throw new Error('missing DTEK house');
            return address;
        },
        yasnoGroup: () => {
            if (seen.length !== 2) throw new Error('missing Yasno house');
            return { group: '5.2' };
        },
    }, { sleep: async () => {} });
    assert.equal(seen.length, 3);
    assert.deepEqual(result.target, seen[1]);
    assert.deepEqual(result.updated, ['yasnoGroup']);
    assert.equal(result.data['dtek-address.json'], undefined);
    assert.equal(result.errors.address, 'missing DTEK house');
});

test('a newly resolved Yasno address does not inherit a previous DTEK group or push notice', async () => {
    const stale = { ...address, group: 'GPV13.1', sub_type: 'Екстрені відключення' };
    const result = await collectData({ 'dtek-address.json': stale }, {
        yasnoGroup: () => ({ group: '5.2' }),
    }, { browser: async () => ({ steps: [
        { name: 'schedule', ok: true, data: { ...empty, schedules: {} } },
        { name: 'address', ok: false, error: 'Address HTTP 403' },
    ] }) });
    assert.equal(result.data['dtek-outages.json'].group, null);
    assert.deepEqual(result.data['dtek-address.json'], { ...stale, previousAddress: true });
    assert.equal(result.attempts.length, 1);
    const sent = [];
    const errors = await notifySources({ ...result, states: { dtek: initial }, config, now: new Date(stale.lastUpdate),
        wait: async () => {}, apiKey: 'test', send: async payload => { sent.push(payload); return { delivered: true }; },
        acknowledge: async () => {} });
    assert.deepEqual(errors, {});
    assert.deepEqual(sent, []);
});

test('each provider follows its own address lookup when only assignments change', async () => {
    const now = new Date('2026-11-05T09:00:00Z');
    const timestamp = Date.parse('2026-11-05T00:00:00+02:00') / 1000;
    const dtek = { [timestamp]: { 'GPV1.1': { 1: 'no' }, 'GPV13.1': { 4: 'no' } } };
    const yasnoGroup = start => ({ today: { status: 'ScheduleApplies', date: '2026-11-05',
        slots: [{ type: 'Definite', start, end: start + 60 }] } });
    const yasno = { '1.1': yasnoGroup(0), '13.1': yasnoGroup(180) };
    const house = reasons => processAddressData({ data: { 1: { ...address, sub_type_reason: reasons } } }, '1', now);
    const first = await collectData({}, {
        schedule: () => processData('DisconSchedule.fact = ' + JSON.stringify({ data: dtek, today: timestamp }), now),
        address: () => house(['GPV1.1', 'GPV13.1']), yasno: () => processYasnoData(yasno, now),
        yasnoGroup: () => ({ group: '13.1', secondGroup: '1.1', lastUpdate: now.toISOString() }),
    });
    const second = await collectData(first.data, { address: () => house(['13.1']),
        yasnoGroup: () => ({ group: '1.1', lastUpdate: now.toISOString() }) });
    const missing = await collectData(second.data, { address: () => house([]),
        yasnoGroup: () => ({ group: '5.2', lastUpdate: now.toISOString() }) });
    for (const [file, schedules, firstStart, secondStart] of [
        ['outages.json', yasno, 180, 0], ['dtek-outages.json', dtek, 0, 180],
    ]) {
        for (const [result, start] of [[first, firstStart], [second, secondStart]]) {
            assert.deepEqual(result.errors, {});
            assert.deepEqual(result.data[file].days[0].outages, [{ start, end: start + 60 }]);
            assert.deepEqual(result.data[file].schedules, schedules);
        }
        assert.deepEqual(first.data[file].secondLine.days[0].outages, [{ start: secondStart, end: secondStart + 60 }]);
        assert.equal(second.data[file].secondLine, undefined);
        assert.deepEqual(missing.data[file].days, []);
        assert.equal(missing.data[file].group, null);
        assert.deepEqual(missing.data[file].schedules, schedules);
    }
    const states = { dtek: { ...initial, groups: {} } };
    states.dtek.groups['13.1'] = [{ date: '2026-11-05', outages: [{ start: 180, end: 240 }] }];
    const errors = await notifySources({ ...missing, states, config, now, wait: async () => {},
        send: async () => assert.fail('Unresolved group must not send cancellation'),
        acknowledge: async () => assert.fail('Unresolved group must not erase known schedule'),
    });
    assert.deepEqual(errors, {});
});

test('publishes the last usable schedule through repeated empty Yasno emergency updates', async () => {
    const date = '2026-11-05';
    const now = new Date(date + 'T12:00:00Z');
    const next = new Date(date + 'T12:06:00Z');
    const group = '13.1';
    const entry = (status, start) => ({ today: { date, status, slots: [{ type: 'Definite', start, end: start + 60 }] } });
    const load = (status, time) => processYasnoData({ [group]: entry(status, 60), '18.1': entry(status, 180) }, time, group);
    const saved = await collectData({}, { yasno: () => load('ScheduleApplies', now), yasnoGroup: () => ({ group, secondGroup: '18.1' }) });
    const loaders = { yasno: () => load('EmergencyShutdowns', next) };
    const first = await collectData(saved.data, loaders);
    const second = await collectData(JSON.parse(JSON.stringify(first.data)), loaders);
    for (const { data } of [first, second]) {
        const yasno = data['outages.json'];
        assert.deepEqual(yasno.days, []);
        assert.equal(yasno.today.status, 'EmergencyShutdowns');
        assert.deepEqual(yasno.previousSchedule, { source: 'yasno', schedule: {
            group, lastUpdate: now.toISOString(), days: saved.data['outages.json'].days,
        } });
        assert.equal(yasno.secondLine.previousSchedule.schedule.group, '18.1');
        assert.deepEqual(yasno.secondLine.previousSchedule.schedule.days[0].outages, [{ start: 180, end: 240 }]);
    }
    const resumed = await collectData(second.data, { yasno: () => load('ScheduleApplies', next) });
    assert.equal(resumed.data['outages.json'].previousSchedule, undefined);
    const expired = await collectData(second.data, { yasno: () => load('EmergencyShutdowns', new Date('2026-11-05T22:00:00Z')) });
    assert.equal(expired.data['outages.json'].previousSchedule, undefined);
});

test('one browser session supplies both DTEK feeds while Yasno is still loading', async () => {
    const yasno = Promise.withResolvers();
    let sessions = 0;
    const result = await collectData({}, { yasno: () => yasno.promise }, {
        browser: async () => {
            sessions++;
            yasno.resolve(empty);
            return { steps: [{ name: 'schedule', ok: true, data: empty }, { name: 'address', ok: true, data: address }] };
        },
    });
    assert.equal(sessions, 1);
    assert.deepEqual(result.updated.sort(), ['address', 'schedule', 'yasno']);
    assert.deepEqual(result.httpErrors, {});
    assert.deepEqual(result.recovered, []);
    assert.deepEqual(result.errors, {});
});

test('browser errors keep the previous DTEK data and timestamps for only the affected feeds', async () => {
    const previous = { 'dtek-outages.json': empty, 'dtek-address.json': address };
    const fresh = { ...empty, lastUpdate: '2026-11-06T00:00:00Z' };
    const partial = await collectData(previous, {}, { sleep: async () => {}, browser: async () => ({ steps: [
        { name: 'schedule', ok: true, data: fresh }, { name: 'address', ok: false, error: 'No CSRF' },
    ] }) });
    assert.deepEqual(partial.updated, ['schedule']);
    assert.deepEqual(partial.data, { ...previous, 'dtek-outages.json': fresh });
    assert.deepEqual(partial.errors, { address: 'browser: No CSRF' });
    assert.deepEqual(partial.httpErrors, {});

    const failed = await collectData(previous, { yasno: () => fresh }, {
        browser: async () => { throw new Error('Chromium unavailable'); },
    });
    assert.deepEqual(failed.updated, ['yasno']);
    assert.deepEqual(failed.data, { ...previous, 'outages.json': fresh });
    assert.deepEqual(failed.errors, { address: 'browser: Chromium unavailable', schedule: 'browser: Chromium unavailable' });
    assert.deepEqual(failed.httpErrors, {});
});

test('one browser session recovers both failed DTEK sources after HTTP retries', async () => {
    let attempts = 0;
    let sessions = 0;
    const fail = async () => { attempts++; throw new Error('blocked'); };
    const result = await collectData({}, { schedule: fail, address: fail, yasno: async () => empty }, {
        sleep: async () => {}, browser: async () => {
            sessions++;
            assert.equal(attempts, 6);
            return { steps: [{ name: 'schedule', ok: true, data: empty }, { name: 'address', ok: true, data: address }] };
        },
    });
    assert.equal(sessions, 1);
    assert.equal(new Set(result.attempts.map(t => JSON.stringify(t))).size, 4);
    assert.deepEqual(result.errors, {});
    assert.deepEqual(result.httpErrors, { schedule: 'blocked', address: 'blocked' });
    assert.deepEqual(result.recovered, ['schedule', 'address']);
    assert.deepEqual(result.updated.sort(), ['address', 'schedule', 'yasno']);
    assert.deepEqual(result.data, { 'dtek-outages.json': empty, 'dtek-address.json': address, 'outages.json': empty });
});

test('browser partial success preserves failed data and never replaces successful HTTP data', async () => {
    const fresh = { ...empty, lastUpdate: '2026-11-06T00:00:00Z' };
    const fail = async () => { throw new Error('blocked'); };
    const browser = async () => ({ steps: [
        { name: 'schedule', ok: true, data: empty },
        { name: 'address', ok: false, error: 'No CSRF' },
    ] });
    const result = await collectData({ 'dtek-address.json': address }, {
        schedule: async () => fresh, address: fail,
    }, { sleep: async () => {}, browser });
    assert.equal(result.data['dtek-outages.json'], fresh);
    assert.equal(result.data['dtek-address.json'], address);
    assert.deepEqual(result.updated, ['schedule']);
    assert.match(result.errors.address, /blocked; browser: No CSRF/);
    const partial = await collectData({ 'dtek-address.json': address }, { schedule: fail, address: fail }, {
        sleep: async () => {}, browser,
    });
    assert.deepEqual(partial.recovered, ['schedule']);
    assert.equal(partial.data['dtek-address.json'], address);
    assert.equal(collectionFailed(partial), false);
});

test('browser setup failure or timeout retains data and successful Yasno update', async () => {
    const result = await collectData({ 'dtek-outages.json': empty }, {
        schedule: async () => { throw new Error('HTTP 500'); }, yasno: async () => empty,
    }, { sleep: async () => {}, browser: async () => { throw new Error('timeout'); } });
    assert.equal(result.data['dtek-outages.json'], empty);
    assert.deepEqual(result.updated, ['yasno']);
    assert.equal(result.errors.schedule, 'HTTP 500; browser: timeout');
    assert.equal(collectionFailed(result), false);
});

test('Yasno failure alone never starts a browser', async () => {
    const result = await collectData({}, {
        schedule: async () => empty, address: async () => address,
        yasno: async () => { throw new Error('HTTP 500'); },
    }, { sleep: async () => {}, browser: async () => assert.fail('unexpected browser') });
    assert.deepEqual(result.recovered, []);
    assert.deepEqual(result.errors, { yasno: 'HTTP 500' });
});

test('collection fails only when no source could update', () => {
    assert.equal(collectionFailed({ updated: ['schedule', 'address'], errors: { yasno: 'HTTP 500' } }), false);
    assert.equal(collectionFailed({ updated: ['yasno'], errors: { schedule: 'HTTP 500', address: 'HTTP 500' } }), false);
    assert.equal(collectionFailed({ updated: [], errors: { yasno: 'HTTP 500' } }), true);
    assert.equal(collectionFailed({ updated: ['schedule', 'address', 'yasno'], errors: {} }), false);
});

test('Yasno failure preserves its data and does not prevent DTEK publication and push', async () => {
    let attempts = 0;
    const result = await collectData({ 'outages.json': empty }, {
        schedule: async () => empty,
        address: async () => ({ ...address, sub_type: 'Екстрені відключення' }),
        yasno: async () => { attempts++; throw new Error('Upstream HTTP 503'); },
    }, { sleep: async () => {} });
    assert.equal(attempts, 3);
    assert.equal(result.data['outages.json'], empty);
    assert.equal(collectionFailed(result), false);
    let published = false;
    const accepted = [];
    const errors = await notifySources({ ...result, states: { dtek: initial }, config, apiKey: 'test',
        now: new Date(address.lastUpdate),
        wait: async data => { assert.deepEqual(data, result.data); published = true; },
        send: async () => { assert.equal(published, true); return { delivered: true, id: 'accepted' }; },
        acknowledge: async source => { accepted.push(source); },
    });
    assert.deepEqual(errors, {});
    assert.deepEqual(accepted, ['dtek']);
});

test('failed sources retain their timestamp while successful sources update independently', async () => {
    const previous = { 'dtek-outages.json': empty, 'dtek-address.json': address };
    const result = await collectData(previous, {
        schedule: async () => { throw new Error('blocked'); },
        address: async () => ({ ...address, sub_type: 'Екстрені відключення' }),
        yasno: async () => empty,
    }, { sleep: async () => {} });
    assert.deepEqual(result.data['dtek-outages.json'], empty);
    assert.equal(result.data['dtek-address.json'].sub_type, 'Екстрені відключення');
    assert.equal(result.errors.schedule, 'blocked');
    assert.deepEqual(result.updated.sort(), ['address', 'yasno']);
});

test('publication verification rejects old fetch timestamps and retries until all files match', async () => {
    let time = 0;
    await waitForPublication({ 'outages.json': empty }, config.siteUrl, {
        fetchImpl: async () => Response.json(time === 0 ? { ...empty, lastUpdate: 'old' } : empty),
        sleep: async ms => { time += ms; }, clock: () => time, timeoutMs: 100, intervalMs: 10,
    });
    assert.equal(time, 10);
});

test('publication delay can expire an address notice without losing the Yasno schedule push', async t => {
    const lastUpdate = '2026-12-31T15:10:00Z';
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse(lastUpdate) });
    const states = { dtek: initial };
    const data = {
        'dtek-address.json': { ...address, sub_type: 'Аварійні ремонтні роботи',
            start_date: '16:55 31.12.2026', end_date: '20:55 31.12.2026', lastUpdate },
        'outages.json': { group: '13.1', lastUpdate,
            days: [{ date: '2027-01-01', outages: [{ start: 0, end: 60 }] }] },
    };
    const sent = [];
    const options = { data, states, config, updated: ['address', 'yasno'], apiKey: 'test',
        wait: async () => t.mock.timers.tick(1),
        send: async (payload, key, { expiresAt }) => {
            sent.push([payload.headings.uk, payload.contents.uk, payload.ttl, expiresAt]);
            return { delivered: true };
        },
        acknowledge: async (key, state) => { states[key] = state; } };
    assert.deepEqual(await notifySources(options), {});
    assert.deepEqual(sent, [['ЯСНО', 'нові графіки відключень', 3600, undefined]]);
    assert.equal(states.dtek.address.start_date, '16:55 31.12.2026');
    data['dtek-address.json'].lastUpdate = new Date().toISOString();
    assert.deepEqual(await notifySources(options), {});
    assert.equal(sent.length, 1);
});

test('emergency address changes require a fresh address fetch even when a newer schedule is published', async t => {
    const threshold = 30 * 60 * 1000;
    const lastUpdate = address.lastUpdate;
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse(lastUpdate) + threshold });
    for (const sub_type of ['Екстрені відключення', 'Аварійні ремонтні роботи']) {
        const active = { ...address, sub_type };
        for (const [before, reported] of [[address, active], [active, address]]) {
            t.mock.timers.setTime(Date.parse(lastUpdate) + threshold);
            const states = { dtek: { ...initial, address: before } };
            const data = { 'dtek-address.json': reported, 'outages.json': { group: '13.1',
                lastUpdate: new Date().toISOString(), days: [{ date: '2026-11-06', outages: [{ start: 0, end: 60 }] }] } };
            const sent = [];
            const options = { data, states, config, apiKey: 'test', updated: ['yasno'],
                wait: async () => t.mock.timers.tick(1),
                send: async payload => { sent.push(payload.contents.uk); return { delivered: true }; },
                acknowledge: async (key, state) => { states[key] = state; } };
            assert.deepEqual(await notifySources(options), {});
            assert.deepEqual(sent, ['нові графіки відключень']);
            assert.equal(states.dtek.address.sub_type, before.sub_type);
            assert.deepEqual(await notifySources(options), {});
            assert.equal(sent.length, 1);

            data['dtek-address.json'] = { ...reported, lastUpdate: new Date().toISOString() };
            assert.deepEqual(await notifySources(options), {});
            assert.equal(sent[1], reported.sub_type.toLowerCase() ||
                (sub_type === 'Екстрені відключення' ? 'скасовано екстрені відключення' : 'скасовано аварійні відключення'));
            assert.deepEqual(await notifySources(options), {});
            assert.equal(sent.length, 2);
        }
    }
});

test('no push occurs before publication and failed sends keep their previous revision', async () => {
    const data = { 'dtek-outages.json': empty, 'dtek-address.json': { ...address, sub_type: 'Екстрені відключення' },
        'outages.json': { ...empty, today: { status: 'EmergencyShutdowns' } } };
    const states = { dtek: initial, yasno: initial };
    const accepted = [];
    let published = false;
    const options = { data, states, updated: ['address', 'yasno'], config, apiKey: 'test',
        now: new Date(address.lastUpdate),
        wait: async () => { published = true; },
        send: async payload => {
            assert.equal(published, true);
            if (payload.headings.uk === 'ДТЕК') throw new Error('rejected');
            return { delivered: true, id: 'id' };
        },
        acknowledge: async (source, state) => { accepted.push(source); states[source] = state; },
    };
    const errors = await notifySources(options);
    assert.deepEqual(errors, { dtek: 'rejected' });
    assert.deepEqual(accepted, []);
    assert.equal(states.dtek.revision, 'initial');
    assert.equal(states.yasno.revision, 'initial');
    await assert.rejects(notifySources({ ...options, wait: async () => { throw new Error('not published'); },
        send: async () => assert.fail('must not send') }), /not published/);
});

test('persisted acknowledgements suppress repeated runs for both providers despite new fetch timestamps', async () => {
    const states = { dtek: structuredClone(initial), yasno: structuredClone(initial) };
    const data = { 'dtek-outages.json': empty,
        'dtek-address.json': { ...address, sub_type: 'Екстрені відключення' },
        'outages.json': { ...empty, today: { status: 'EmergencyShutdowns' } } };
    const sent = [];
    const options = { data, states, updated: ['schedule', 'address', 'yasno'], config, apiKey: 'test',
        now: new Date('2026-11-05T00:00:00Z'), wait: async () => {},
        send: async payload => { sent.push(payload); return { delivered: true, id: payload.idempotency_key }; },
        acknowledge: async (source, state) => { states[source] = JSON.parse(JSON.stringify(state)); },
    };
    assert.deepEqual(await notifySources(options), {});
    assert.equal(sent.length, 1);
    const acknowledged = structuredClone(states);
    for (let run = 1; run <= 3; run++) {
        for (const value of Object.values(data)) value.lastUpdate = `2026-11-05T00:${run}5:00Z`;
        assert.deepEqual(await notifySources(options), {});
        assert.deepEqual(states, acknowledged);
    }
    assert.equal(sent.length, 1);
    data['dtek-address.json'] = address;
    data['outages.json'].today.status = 'ScheduleApplies';
    await notifySources(options);
    assert.equal(sent.length, 2); // Only DTEK sends a cancellation.
    assert.ok(sent.every(payload => payload.headings.uk === 'ДТЕК'));
    await notifySources(options);
    assert.equal(sent.length, 2);
    data['dtek-address.json'] = { ...address, sub_type: 'Екстрені відключення' };
    data['outages.json'].today.status = 'EmergencyShutdowns';
    await notifySources(options);
    assert.equal(sent.length, 3);
    assert.equal(new Set(sent.map(payload => payload.idempotency_key)).size, 3);
});

test('accepted push followed by failed state persistence retries with the same idempotency key', async () => {
    const states = { dtek: structuredClone(initial), yasno: structuredClone(initial) };
    const data = { 'dtek-outages.json': empty, 'dtek-address.json': { ...address, sub_type: 'Екстрені відключення' } };
    const keys = [];
    const options = { data, states, updated: ['address'], config, apiKey: 'test', wait: async () => {},
        now: new Date(address.lastUpdate),
        send: async payload => { keys.push(payload.idempotency_key); return { delivered: true, id: 'accepted' }; },
        acknowledge: async () => { throw new Error('git push failed'); },
    };
    assert.deepEqual(await notifySources(options), { dtek: 'git push failed' });
    data['dtek-address.json'].lastUpdate = '2026-11-05T01:00:00Z';
    options.now = new Date(data['dtek-address.json'].lastUpdate);
    options.acknowledge = async (source, state) => { states[source] = state; };
    assert.deepEqual(await notifySources(options), {});
    assert.equal(keys.length, 2);
    assert.equal(keys[0], keys[1]);
    await notifySources(options);
    assert.equal(keys.length, 2);
});

test('publishes a new Yasno schedule once and deduplicates DTEK catching up, including after a failed acknowledgement', async () => {
    const now = new Date('2026-11-05T12:00:00Z');
    const yasno = { lastUpdate: now.toISOString(), group: '13.1',
        days: [{ date: '2026-11-06T00:00:00+02:00', outages: [{ start: 60, end: 90 }, { start: 90, end: 120 }] }] };
    const data = { 'dtek-outages.json': empty, 'outages.json': yasno };
    const sent = [];
    const states = { dtek: initial };
    const options = { data, states, config, apiKey: 'test', updated: ['yasno'], now, wait: async () => {},
        send: async payload => { sent.push(payload); return { delivered: true }; },
        acknowledge: async () => { throw new Error('save failed'); },
    };
    assert.deepEqual(await notifySources(options), { yasno: 'save failed' });
    assert.equal(sent[0].headings.uk, 'ЯСНО');
    assert.equal(sent[0].contents.uk, 'нові графіки відключень');
    data['dtek-outages.json'] = { group: 'GPV13.1', lastUpdate: now.toISOString(),
        days: [{ date: '2026-11-05T22:00:00Z', outages: [{ start: 60, end: 120 }] }] };
    options.updated = ['schedule'];
    options.acknowledge = async (key, value) => { states[key] = value; };
    assert.deepEqual(await notifySources(options), {});
    assert.equal(sent[1].idempotency_key, sent[0].idempotency_key);
    yasno.lastUpdate = '2026-11-05T12:06:00Z';
    assert.deepEqual(await notifySources(options), {});
    assert.equal(sent.length, 2);
    yasno.days[0].outages[1].end = 180;
    assert.deepEqual(await notifySources(options), {});
    assert.equal(sent[2].contents.uk, 'зміни у графіках відключень');
});

test('emergency updates preserve intervals previously published by either provider', async () => {
    const today = { date: '2026-11-05', outages: [{ start: 60, end: 120 }] };
    const tomorrow = { date: '2026-11-06', outages: [{ start: 180, end: 240 }] };
    const days = [today, tomorrow];
    const now = new Date('2026-11-05T12:00:00Z');
    for (const firstSource of ['dtek', 'yasno']) {
        const data = { 'dtek-address.json': address };
        const states = { dtek: initial };
        const messages = [];
        let fetchTime = now.getTime();
        async function update(source, days, status = 'ScheduleApplies') {
            const file = source === 'dtek' ? 'dtek-outages.json' : 'outages.json';
            data[file] = { group: source === 'dtek' ? 'GPV13.1' : '13.1', days,
                today: { status }, lastUpdate: new Date(fetchTime++).toISOString() };
            assert.deepEqual(await notifySources({ data, states, config, now, apiKey: 'test',
                updated: [source === 'dtek' ? 'schedule' : 'yasno'], wait: async () => {},
                send: async payload => { messages.push(payload.contents.uk); return { delivered: true }; },
                acknowledge: async (key, state) => { states[key] = state; },
            }), {});
        }
        await update(firstSource, days);
        for (const source of ['yasno', 'dtek']) {
            await update('yasno', [], 'EmergencyShutdowns');
            assert.deepEqual(states.dtek.days, days);
            await update(source, days);
        }
        assert.deepEqual(messages, ['нові графіки відключень']);

        const edited = { ...tomorrow, outages: [{ start: 180, end: 300 }] };
        await update('yasno', [edited], 'EmergencyShutdowns');
        assert.deepEqual(states.dtek.days, [today, edited]);
        assert.deepEqual(messages, ['нові графіки відключень', 'зміни у графіках відключень']);
        await update('dtek', []);
        assert.deepEqual(states.dtek.days, []);
        assert.equal(messages.at(-1), 'скасовано графіки відключень');
    }
});

test('migrates the address schedule silently and follows reassignment without duplicate pushes', async () => {
    const timestamp = '2026-11-05T00:00:00+02:00';
    const group = end => ({ today: { date: timestamp, status: 'ScheduleApplies',
        slots: [{ type: 'Definite', start: 0, end }] } });
    const schedules = { '13.1': group(60), '1.1': group(120), '2.1': group(30) };
    const data = { 'outages.json': { ...empty, schedules }, 'dtek-address.json': address };
    const states = { dtek: { revision: 'previous-two-groups', address, groups: {
        '13.1': [{ date: '2026-11-05', outages: [{ start: 0, end: 60 }] }],
        '1.1': [{ date: '2026-11-05', outages: [{ start: 0, end: 120 }] }],
    } } };
    const messages = [];
    let assignedGroup = '13.1';
    const run = async () => {
        const publication = await collectData(data, { yasnoGroup: async () => ({ group: assignedGroup }) });
        return notifySources({ ...publication, states, config, apiKey: 'test',
            now: new Date(timestamp), wait: async () => {},
            send: async payload => { messages.push(payload.contents.uk); return { delivered: true, id: 'test' }; },
            acknowledge: async (key, value) => { states[key] = value; },
        });
    };
    assert.deepEqual(await run(), {});
    assert.equal(states.dtek.groups, undefined);
    assert.equal(states.dtek.days[0].outages[0].end, 60);
    assert.deepEqual(messages, []);
    const afterMigration = states.dtek.revision;
    schedules['1.1'] = group(180);
    await run();
    assert.equal(states.dtek.revision, afterMigration);
    assignedGroup = '2.1';
    schedules[assignedGroup] = group(60);
    await run();
    assert.equal(states.dtek.revision, afterMigration);
    schedules[assignedGroup] = group(90);
    await run();
    schedules[assignedGroup].today.slots = [];
    await run();
    assert.deepEqual(messages, ['зміни у графіках відключень', 'скасовано графіки відключень']);
    const revision = states.dtek.revision;
    delete schedules['1.1'];
    schedules['13.1'] = group(480);
    await run();
    schedules['1.1'] = group(240);
    await run();
    assert.equal(states.dtek.revision, revision);
    assert.equal(messages.length, 2);
});
