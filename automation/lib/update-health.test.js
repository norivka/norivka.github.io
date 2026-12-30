const { test } = require('node:test');
const assert = require('node:assert/strict');
const { assessUpdateHealth } = require('./update-health');
const { FILES } = require('./github-pipeline');

const now = Date.parse('2026-11-05T00:30:00Z');
const run = { created_at: '2026-11-05T00:25:00Z', status: 'completed', conclusion: 'success' };
const fresh = { lastUpdate: run.created_at };
const old = { lastUpdate: '2026-11-04T22:00:00Z' };
const files = {
    [FILES.schedule]: { ...fresh, group: 'GPV13.1', days: [] },
    [FILES.address]: { ...fresh, group: 'GPV13.1' },
    [FILES.yasno]: { ...fresh, group: '13.1', days: [] },
    [FILES.yasnoGroup]: { ...fresh, group: '13.1' },
};
const healthy = { errors: [], warnings: [] };

test('health tolerates transient failures but reports three consecutive failed runs', () => {
    const failed = { ...run, conclusion: 'failure' };
    assert.deepEqual(assessUpdateHealth([run], files, now), healthy);
    assert.deepEqual(assessUpdateHealth([failed, failed, run], files, now), healthy);
    const runs = [{ ...run, status: 'in_progress' }, failed, failed, failed];
    const result = assessUpdateHealth(runs, { ...files, [FILES.address]: old }, now);
    assert.match(result.errors[0], /three completed/);
    assert.equal(result.warnings.length, 1);
});

test('stopped dispatches and GitHub API failures remain fatal with fresh public data', () => {
    assert.match(assessUpdateHealth([], files, now).errors[0], /No update workflow/);
    assert.match(assessUpdateHealth([{ ...run, created_at: old.lastUpdate }], files, now).errors[0], /Worker cron/);
    const { errors } = assessUpdateHealth(new Error('HTTP 403'), files, now);
    assert.deepEqual(errors, ['Cannot check update runs: HTTP 403']);
});

test('one unavailable provider produces one warning, including both stale file timestamps', () => {
    for (const [name, schedule, address] of [
        ['DTEK', FILES.schedule, FILES.address], ['Yasno', FILES.yasno, FILES.yasnoGroup],
    ]) {
        const { errors, warnings } = assessUpdateHealth([run], { ...files, [schedule]: old, [address]: old }, now);
        assert.deepEqual(errors, []);
        assert.equal(warnings.length, 1);
        assert.ok(warnings[0].startsWith(name));
        assert.ok(warnings[0].includes(schedule) && warnings[0].includes(address));
        assert.match(warnings[0], /20 minutes.*2026-11-04T22:00:00\.000Z/);
    }
});

test('missing, invalid, future and unreadable files only degrade their own provider', () => {
    for (const file of Object.values(FILES)) {
        for (const value of [undefined, { lastUpdate: 'bad' }, { lastUpdate: '2026-11-06T00:00:00Z' }, new Error('HTTP 404')]) {
            const { errors, warnings } = assessUpdateHealth([run], { ...files, [file]: value }, now);
            assert.deepEqual(errors, []);
            assert.equal(warnings.length, 1);
            assert.ok(warnings[0].includes(file));
        }
    }
});

test('both unavailable providers fail even if each has one recent file', () => {
    for (const broken of [
        { [FILES.schedule]: old, [FILES.yasno]: old },
        { [FILES.address]: { ...files[FILES.address], previousAddress: true }, [FILES.yasno]: new Error('HTTP 502') },
        { [FILES.schedule]: { ...fresh, group: 'GPV13.1' }, [FILES.yasnoGroup]: { ...fresh, group: null } },
    ]) {
        const { errors, warnings } = assessUpdateHealth([run], { ...files, ...broken }, now);
        assert.deepEqual(warnings, []);
        assert.equal(errors.length, 2);
        assert.match(errors[0], /^DTEK/);
        assert.match(errors[1], /^Yasno/);
    }
});

test('an empty emergency schedule at the 20 minute boundary is usable regardless of retained intervals', () => {
    const yasno = { ...files[FILES.yasno], lastUpdate: '2026-11-05T00:10:00Z',
        today: { status: 'EmergencyShutdowns' }, previousSchedule: { source: 'yasno', schedule: old } };
    const input = { ...files, [FILES.yasno]: yasno };
    assert.deepEqual(assessUpdateHealth([run], input, now), healthy);
    assert.equal(assessUpdateHealth([run], input, now + 1).warnings.length, 1);
});
