const { test } = require('node:test');
const assert = require('node:assert/strict');
const { openDtekPage } = require('./dtek-browser-page');

test('DTEK HTTP 403 stops at response headers without waiting for the DOM or schedule', async () => {
    const report = {};
    const page = {
        async goto(url, options) {
            assert.equal(options.waitUntil, 'commit');
            return { status: () => 403 };
        },
    };
    await assert.rejects(openDtekPage(page, report), /initial HTTP 403/);
    assert.equal(report.httpStatus, 403);
});

test('DTEK HTTP 200 still waits for the document and schedule', async () => {
    const report = {};
    const waits = [];
    await openDtekPage({
        async goto(url) {
            assert.equal(url, 'https://www.dtek-dnem.com.ua/ua/shutdowns');
            return { status: () => 200 };
        },
        waitForLoadState: async state => waits.push(state),
        waitForFunction: async () => waits.push('schedule'),
    }, report);
    assert.equal(report.httpStatus, 200);
    assert.deepEqual(waits, ['domcontentloaded', 'schedule']);
});
