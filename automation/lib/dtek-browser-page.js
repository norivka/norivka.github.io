async function openDtekPage(page, report) {
    const response = await page.goto('https://www.dtek-dnem.com.ua/ua/shutdowns/', {
        referer: 'https://www.dtek-dnem.com.ua/ua',
        waitUntil: 'commit',
    });
    report.httpStatus = response?.status();
    if (report.httpStatus === 403) {
        throw new Error('DTEK: access denied (initial HTTP 403)');
    }

    await page.waitForLoadState('domcontentloaded');
    try {
        await page.waitForFunction(() => [...document.scripts].some(script =>
            /DisconSchedule\.fact\s*=/.test(script.textContent)) &&
            Boolean(document.querySelector('meta[name="csrf-token"]')));
    } catch { /* Inspect the resulting page even if only one data source loaded. */ }
}

module.exports = { openDtekPage };
