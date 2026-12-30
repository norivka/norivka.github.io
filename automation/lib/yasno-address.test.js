const { test } = require('node:test');
const assert = require('node:assert/strict');

test('resolves the Yasno group for house 5 without confusing similar house numbers', async t => {
    const { fetchYasnoGroup } = await import('../src/providers.ts');
    const cases = [
        ['cities', { query: 'с. Любимівка' }, [{ id: 10, value: 'с. Любимівка' }]],
        ['streets', { cityId: '10', query: 'вул. Передова' }, [{ id: 20, value: 'вул. Передова' }]],
        ['houses', { cityId: '10', streetId: '20', query: '5' }, [
            { id: 30, value: '15' }, { id: 31, value: '5А' }, { id: 32, value: '5' },
        ]],
        ['group', { cityId: '10', streetId: '20', houseId: '32' }, { group: 7, subgroup: 2 }],
    ];
    t.mock.method(globalThis, 'fetch', async input => {
        const url = new URL(input);
        const [path, params, response] = cases.shift();
        assert.equal(url.pathname, '/api/blackout-service/public/shutdowns/addresses/v2/' + path);
        assert.deepEqual(Object.fromEntries(url.searchParams), { regionId: '3', dsoId: '301', ...params });
        return Response.json(response);
    });
    const now = new Date('2026-12-02T09:30:00Z');
    assert.deepEqual(await fetchYasnoGroup({ street: 'вул. Передова', house: '5' }, now), { group: '7.2', lastUpdate: now.toISOString() });
    assert.equal(cases.length, 0);
});

test('rejects missing and ambiguous exact address matches', async t => {
    const { fetchYasnoGroup } = await import('../src/providers.ts');
    const responses = [[], [{ id: 10, value: 'с. Любимівка' }, { id: 11, value: 'с. Любимівка' }]];
    const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json(responses.shift()));
    for (let i = 0; i < 2; i++) await assert.rejects(fetchYasnoGroup({ street: 'вул. Передова', house: '5' }), /unique Yasno address ID in cities/);
    assert.equal(fetch.mock.callCount(), 2);
});
