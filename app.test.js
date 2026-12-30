const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const warning = {
    sub_type: 'Аварійні ремонтні роботи',
    start_date: '23:16 31.10.2026', end_date: '10:50 01.11.2026',
    lastUpdate: '2026-11-01T06:40:00Z', sourceUpdate: '08:31 01.11.2026'
};
const schedule = { group: '13.1', days: [], lastUpdate: '2026-11-01T06:00:00Z' };

function element() {
    return {
        hidden: true, children: [], innerHTML: '', textContent: '',
        replaceChildren() { this.children = []; },
        append(child) { this.children.push(child); }
    };
}

function createApp(fetch, dataBaseUrl = '', search = '') {
    const content = element();
    const notice = element();
    const freshness = element();
    const indicator = element();
    const subtitle = element();
    const emergency = element();
    const emergencyMessage = element();
    const emergencyUpdate = element();
    const context = vm.createContext({
        AbortSignal, URLSearchParams,
        window: { location: { search }, OUTAGE_DATA_BASE_URL: dataBaseUrl },
        fetch, console: { error() {} }, setInterval() {}, clearInterval() {},
        document: {
            hidden: true,
            getElementById: id => ({ content, 'dtek-notice': notice, 'data-freshness': freshness,
                'schedule-update': indicator, 'schedule-group': subtitle, 'yasno-emergency': emergency,
                'yasno-emergency-message': emergencyMessage, 'yasno-emergency-update': emergencyUpdate }[id]),
            createElement: element,
            addEventListener() {}, querySelectorAll: () => []
        }
    });
    for (const script of ['schedule-source.js', 'app.js']) {
        vm.runInContext(fs.readFileSync(path.join(__dirname, script), 'utf8'), context);
    }
    return { context, content, notice, freshness, indicator, subtitle, emergency, emergencyMessage, emergencyUpdate };
}

const response = data => ({ ok: true, json: async () => data });
const settle = () => new Promise(resolve => setImmediate(resolve));
const noticeText = notice => notice.children.map(line => line.textContent).join('\n');

test('schedule download failure still displays the independent address warning', async () => {
    const { content, notice } = createApp(async url => {
        if (url.startsWith('data/dtek-address.json')) return response(warning);
        throw new Error('schedule unavailable');
    });
    await settle();
    assert.match(content.innerHTML, /Помилка завантаження/);
    assert.equal(notice.hidden, false);
    const text = noticeText(notice);
    assert.equal(notice.children[0].textContent, '⚠️ Повідомлення від ДТЕК');
    assert.equal(notice.children[0].className, 'address-notice-title');
    assert.equal(notice.children[1].textContent, warning.sub_type);
    assert.equal(notice.children[1].className, 'address-notice-type');
    assert.equal(text.split(warning.sub_type).length - 1, 1);
    assert.equal(notice.children[2].textContent, 'Початок: 31.10 23:16');
    assert.equal(notice.children[3].textContent, 'Завершення: орієнтовно 01.11 10:50');
    assert.equal(notice.children.at(-1).textContent, 'Інформацію оновлено: 01.11 08:31');
});

test('address download failure still renders the schedule', async () => {
    const { content, notice } = createApp(async url => {
        if (url.startsWith('data/dtek-address.json')) throw new Error('address unavailable');
        return response(schedule);
    });
    await settle();
    assert.match(content.innerHTML, /Інформація щодо графіків відсутня/);
    assert.equal(notice.hidden, true);
});

test('empty address fields remove a prior warning, including its update time', async () => {
    const { context, notice } = createApp(async url => response(
        url.startsWith('data/dtek-address.json') ? warning : schedule
    ));
    await settle();
    assert.equal(notice.hidden, false);
    context.emptyAddress = { sub_type: '', start_date: '', end_date: '', lastUpdate: warning.lastUpdate };
    vm.runInContext('renderDtekNotice(emptyAddress)', context);
    assert.equal(notice.hidden, true);
    assert.equal(notice.children.length, 0);
});

test('upstream message markup is rendered as literal text', async () => {
    const sub_type = '<img src=x onerror=alert(1)> Аварійні роботи';
    const { notice } = createApp(async url => response(
        url.startsWith('data/dtek-address.json') ? { ...warning, sub_type } : schedule
    ));
    await settle();
    assert.equal(notice.children[1].textContent, sub_type);
    assert.equal(notice.innerHTML, '');
});

test('a notice retained for a previous house cannot hide the current Yasno emergency', async () => {
    const { notice, emergency } = createApp(async url => response(
        url.includes('dtek-address') ? { ...warning, previousAddress: true } :
            url.includes('dtek-outages') ? {} : { ...schedule, today: { status: 'EmergencyShutdowns' } }
    ));
    await settle();
    assert.equal(notice.hidden, true);
    assert.equal(emergency.hidden, false);
});

test('compares both timestamps on every refresh, including ties and legacy source links', async () => {
    const dtek = { ...schedule, group: 'GPV13.1',
        days: [{ isToday: true, date: '2026-11-01', outages: [{ start: 60, end: 120 }] }] };
    const yasno = { ...schedule, group: '13.1',
        days: [{ isToday: true, date: '2026-11-01', outages: [{ start: 300, end: 360 }] }] };
    const { context, content, indicator, notice } = createApp(async url => response(
        url.includes('dtek-address') ? warning : url.includes('dtek-outages') ? dtek : yasno
    ), '', '?source=yasno');
    await settle();
    assert.match(indicator.textContent, /Останнє оновлення: .* \(ДТЕК\)$/);
    assert.match(content.innerHTML, /01:00 — 02:00/);
    yasno.lastUpdate = '2026-11-01T08:00:01+02:00';
    await vm.runInContext('loadSchedule()', context);
    assert.match(indicator.textContent, /Останнє оновлення: .* \(ЯСНО\)$/);
    assert.match(content.innerHTML, /05:00 — 06:00/);
    assert.equal(notice.hidden, false);
    dtek.lastUpdate = '2026-11-01T06:00:02Z';
    await vm.runInContext('loadSchedule()', context);
    assert.match(indicator.textContent, /Останнє оновлення: .* \(ДТЕК\)$/);
});

test('uses the available schedule if one source fails', async () => {
    for (const [missingFile, expected] of [['dtek-outages.json', 'ЯСНО'], ['data/outages.json', 'ДТЕК']]) {
        const { indicator, content } = createApp(async url => {
            if (url.includes(missingFile)) throw new Error('offline');
            return response(url.includes('dtek-address') ? warning : { ...schedule, group: url.includes('dtek-outages') ? 'GPV13.1' : '13.1' });
        });
        await settle();
        assert.ok(indicator.textContent.endsWith(`(${expected})`));
        assert.doesNotMatch(content.innerHTML, /Помилка завантаження/);
    }
});

test('address warning is positioned before all schedule content in the page', () => {
    const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
    assert.ok(html.indexOf('id="dtek-notice"') < html.indexOf('id="content"'));
});


test('loads both schedules and the address from the configured data host', async () => {
    const urls = [];
    createApp(async url => {
        urls.push(url.split('?')[0]);
        return response(url.includes('dtek-address') ? warning : schedule);
    }, 'https://norivka-outages.example.workers.dev/');
    await settle();
    const base = 'https://norivka-outages.example.workers.dev/data/';
    assert.deepEqual(urls.sort(), ['dtek-address.json', 'dtek-outages.json', 'outages.json'].map(file => base + file));
});

for (const todayStatus of ['EmergencyShutdowns', 'ScheduleApplies', undefined]) {
    test(`selected Yasno schedule renders today's emergency: ${todayStatus}`, async () => {
        const data = { ...schedule, lastUpdate: '2026-11-01T06:01:00Z',
            today: { status: todayStatus }, tomorrow: { status: 'EmergencyShutdowns' } };
        const { context, notice, emergency } = createApp(async url => response(
            url.includes('dtek-address') ? {} : url.includes('dtek-outages') ? { ...schedule, group: 'GPV13.1' } : data));
        await settle();
        assert.equal(emergency.hidden, todayStatus !== 'EmergencyShutdowns');
        assert.equal(notice.hidden, true);
        data.lastUpdate = schedule.lastUpdate;
        await vm.runInContext('loadSchedule()', context);
        assert.equal(emergency.hidden, true);
    });
}

test('empty Yasno emergency labels retained DTEK intervals and reports the latest Yasno fetch', async () => {
    const now = Date.now();
    const dtek = { group: 'GPV13.1', lastUpdate: new Date(now - 20 * 60000).toISOString(),
        days: [{ date: new Date(now).toISOString(), outages: [{ start: 60, end: 120 }] }] };
    const yasno = { ...schedule, lastUpdate: new Date(now).toISOString(), today: { status: 'EmergencyShutdowns' },
        schedules: { '13.1': { updatedOn: '2026-11-30T09:14:16Z' } } };
    let address = {};
    const { context, emergency, emergencyMessage, emergencyUpdate, notice, content, indicator, freshness, subtitle } = createApp(async url => response(
        url.includes('dtek-address') ? address : url.includes('dtek-outages') ? dtek : yasno));
    await settle();
    assert.equal(emergency.hidden, false);
    assert.equal(emergencyMessage.textContent, '⚠️ ЯСНО повідомляє про екстрені відключення, графіки не діють');
    assert.equal(emergencyUpdate.hidden, false);
    assert.match(emergencyUpdate.textContent, /^Станом на \d{2}:\d{2} \d{1,2} \p{L}+$/u);
    assert.match(content.innerHTML, /01:00 — 02:00/);
    assert.match(content.innerHTML, /Попередній графік ДТЕК/);
    assert.match(indicator.textContent, /^Останнє оновлення: .* \(ЯСНО\)$/);
    assert.equal(subtitle.textContent, 'Група 13.1');
    assert.equal(freshness.hidden, true);
    address = warning;
    await vm.runInContext('loadSchedule()', context);
    assert.equal(notice.hidden, false);
    assert.equal(emergency.hidden, true);
    assert.match(content.innerHTML, /01:00 — 02:00/);
    address = {};
    await vm.runInContext('loadSchedule()', context);
    assert.equal(notice.hidden, true);
    assert.equal(emergency.hidden, false);
    yasno.today.status = 'ScheduleApplies';
    await vm.runInContext('loadSchedule()', context);
    assert.equal(emergency.hidden, true);
    assert.match(indicator.textContent, /^Останнє оновлення: .* \(ЯСНО\)$/);
    assert.doesNotMatch(content.innerHTML, /Попередній графік/);
    assert.match(content.innerHTML, /Інформація щодо графіків відсутня/);
});

test('a new visitor sees the retained Yasno intervals; expired or reassigned intervals stay hidden', async () => {
    const date = new Date().toISOString();
    const day = { date, outages: [{ start: 300, end: 360 }] };
    const retained = { group: '13.1', lastUpdate: date, days: [
        { date: '2020-01-01', outages: [{ start: 60, end: 120 }] }, day,
    ] };
    const yasno = { ...schedule, lastUpdate: date, days: [{ date, outages: [] }],
        today: { status: 'EmergencyShutdowns' }, previousSchedule: { source: 'yasno', schedule: retained } };
    const { context, emergency, emergencyMessage, emergencyUpdate, content, indicator } = createApp(async url => response(
        url.includes('dtek-address') ? {} : url.includes('dtek-outages') ? { ...schedule, group: null } : yasno));
    await settle();
    assert.match(content.innerHTML, /05:00 — 06:00/);
    assert.doesNotMatch(content.innerHTML, /01:00 — 02:00|🔴/);
    assert.match(content.innerHTML, /Попередній графік ЯСНО/);
    assert.match(indicator.textContent, /^Останнє оновлення: .* \(ЯСНО\)$/);
    yasno.group = '1.1';
    await vm.runInContext('loadSchedule()', context);
    assert.doesNotMatch(content.innerHTML, /05:00 — 06:00/);
    assert.equal(emergency.hidden, false);
    assert.equal(emergencyMessage.textContent, '⚠️ Екстрені відключення');
    assert.equal(emergencyUpdate.hidden, false);
});

test('retained intervals never set the footer time or freshness during an emergency', async () => {
    const retained = { ...schedule, lastUpdate: '2026-12-30T05:54:30Z',
        days: [{ date: new Date().toISOString(), outages: [{ start: 60, end: 120 }] }] };
    const yasno = { ...schedule, lastUpdate: '2026-12-30T09:54:36Z', today: { status: 'EmergencyShutdowns' },
        previousSchedule: { source: 'yasno', schedule: retained } };
    let offline = false;
    const { context, content, indicator, freshness } = createApp(async url => {
        if (offline) throw new Error('offline');
        return response(url.includes('data/outages') ? { ...yasno } : {});
    });
    await settle();
    assert.match(content.innerHTML, /01:00 — 02:00/);
    assert.equal(indicator.textContent, 'Останнє оновлення: 30.12, 11:54 (ЯСНО)');
    vm.runInContext("renderFreshness(Date.parse('2026-12-30T10:00:00Z'))", context);
    assert.equal(freshness.hidden, true);
    offline = true;
    await vm.runInContext('loadSchedule()', context);
    vm.runInContext("renderFreshness(Date.parse('2026-12-30T10:10:00Z'))", context);
    assert.equal(freshness.hidden, false);
    assert.equal(indicator.textContent, 'Останнє оновлення: 30.12, 11:54 (ЯСНО)');
    offline = false;
    yasno.lastUpdate = '2026-12-30T10:12:00Z';
    await vm.runInContext('loadSchedule()', context);
    assert.equal(indicator.textContent, 'Останнє оновлення: 30.12, 12:12 (ЯСНО)');
    assert.match(content.innerHTML, /01:00 — 02:00/);
});

test('the emergency notice tracks successful Yasno fetches even when the upstream status stays unchanged', async () => {
    const yasno = { ...schedule, today: { status: 'EmergencyShutdowns' }, lastUpdate: '2026-11-30T14:12:37Z',
        schedules: { '13.1': { updatedOn: '2026-11-30T09:14:16Z' } } };
    let offline = false;
    const { context, emergencyUpdate } = createApp(async url => {
        if (url.includes('dtek-address')) return response({});
        if (url.includes('dtek-outages')) return response(schedule);
        if (offline) throw new Error('offline');
        return response({ ...yasno });
    });
    await settle();
    assert.equal(emergencyUpdate.textContent, 'Станом на 16:12 30 листопада');
    offline = true;
    await vm.runInContext('loadSchedule()', context);
    assert.equal(emergencyUpdate.textContent, 'Станом на 16:12 30 листопада');
    offline = false;
    yasno.lastUpdate = '2026-11-30T14:18:37Z';
    await vm.runInContext('loadSchedule()', context);
    assert.equal(emergencyUpdate.textContent, 'Станом на 16:18 30 листопада');
});

test('staleness warns only for the active schedule at the 15-minute boundary without a prefix', async () => {
    const timestamp = '2026-11-05T00:00:00Z';
    let yasnoTime = timestamp;
    const { context, freshness, notice } = createApp(async url => response(url.includes('dtek-address')
        ? { ...warning, lastUpdate: timestamp } : { ...schedule, lastUpdate: url.includes('dtek-outages') ? timestamp : yasnoTime }));
    await settle();
    vm.runInContext(`renderFreshness(Date.parse('${timestamp}') + 15 * 60000)`, context);
    assert.equal(freshness.hidden, true);
    vm.runInContext(`renderFreshness(Date.parse('${timestamp}') + 15 * 60000 + 1)`, context);
    assert.equal(freshness.textContent, 'Дані не оновлювалися понад 15 хвилин і можуть бути застарілими.');
    assert.doesNotMatch(noticeText(notice), /Дані не оновлювалися/);
    yasnoTime = '2026-11-05T00:15:00Z';
    await vm.runInContext('loadSchedule()', context);
    vm.runInContext(`renderFreshness(Date.parse('${timestamp}') + 16 * 60000)`, context);
    assert.equal(freshness.hidden, true);
    assert.doesNotMatch(noticeText(notice), /Дані не оновлювалися/);

});

test('the freshness note appears once at the bottom of the last visible schedule day', async () => {
    const data = { ...schedule, days: [
        { date: '2026-11-01', isToday: true, outages: [{ start: 60, end: 120 }] },
        { date: '2026-11-02', isToday: false, outages: [{ start: 180, end: 240 }] },
    ] };
    const { context, content } = createApp(async url => response(url.includes('dtek-address') ? {} : data));
    await settle();
    for (const lastInterval of ['03:00 — 04:00', '01:00 — 02:00']) {
        const sections = content.innerHTML.split('<div class="day-section">');
        assert.ok(sections.at(-1).includes(lastInterval));
        assert.match(sections.at(-1), /<p id="data-freshness"[^>]*><\/p><\/div>$/);
        assert.equal(content.innerHTML.match(/id="data-freshness"/g).length, 1);
        data.days[1].outages = [];
        await vm.runInContext('loadSchedule()', context);
    }
});

test('temporary download failures retain the last schedule and show its actual age', async () => {
    let failing = false;
    const { context, content, freshness } = createApp(async url => {
        if (failing) throw new Error('offline');
        return response(url.includes('dtek-address') ? warning : {
            ...schedule, days: [{ date: '2026-11-01', isToday: true, outages: [{ start: 60, end: 120 }] }]
        });
    });
    await settle();
    assert.match(content.innerHTML, /01:00 — 02:00/);
    failing = true;
    await vm.runInContext('loadSchedule()', context);
    assert.match(content.innerHTML, /01:00 — 02:00/);
    assert.equal(freshness.hidden, false);
    assert.match(freshness.textContent, /понад 15 хвилин/);
});

test('shows the address-selected schedule and skips providers with an unresolved group', async () => {
    const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
    assert.match(html, /id="schedule-group"/);
    assert.doesNotMatch(html, /Любимівка, вул\. Центральна/);
    assert.doesNotMatch(html, /Нові графіки|Старі графіки|id="old-content"/);
    const dtek = { lastUpdate: '2026-11-01T08:00:00Z', days: [], group: null,
        schedules: { 1793484000: { 'GPV1.1': { 2: 'no' } } } };
    const day = start => ({ date: '2026-11-01', isToday: true, outages: [{ start, end: start + 60 }] });
    const yasno = { ...schedule, group: '5.2', days: [day(180)] };
    const { context, content, indicator, subtitle } = createApp(async url =>
        response(url.includes('dtek-address') ? warning : url.includes('dtek-outages') ? dtek : yasno));
    await settle();
    assert.equal(subtitle.hidden, false);
    assert.equal(subtitle.textContent, 'Група 5.2');
    assert.match(content.innerHTML, /03:00 — 04:00/);
    assert.doesNotMatch(content.innerHTML, /05:00 — 06:00|01:00 — 02:00/);
    assert.equal(indicator.textContent, 'Останнє оновлення: 01.11, 08:00 (ЯСНО)');
    Object.assign(yasno, { group: '4.2', days: [day(300)] });
    await vm.runInContext('loadSchedule()', context);
    assert.equal(subtitle.textContent, 'Група 4.2');
    assert.match(content.innerHTML, /05:00 — 06:00/);
    yasno.group = null;
    await vm.runInContext('loadSchedule()', context);
    assert.match(content.innerHTML, /Не вдалося визначити графік для черги цієї адреси/);
    assert.equal(subtitle.hidden, true);
    assert.equal(subtitle.textContent, '');
    assert.equal(indicator.hidden, true);
});

test('renders one update footer after the schedule inside the white container', () => {
    const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
    assert.equal(html.match(/id="(?:old-)?schedule-update"/g)?.length, 1);
    assert.match(html, /<div id="content"[^>]*>[\s\S]*?<\/div>\s*<footer id="schedule-update"[^>]*><\/footer>\s*<\/div>/);
});

test('shows only first-line dates and intervals without line headings on load and refresh', async () => {
    const day = (date, start) => ({ date, isToday: false, outages: [{ start, end: start + 60 }] });
    const yasno = { ...schedule, days: [day('2026-12-04', 300), day('2026-12-03T00:00:00+02:00', 60)],
        secondLine: { ...schedule, group: '18.1', lastUpdate: '2026-10-31T06:00:00Z',
            days: [day('2026-12-02', 180)] } };
    const { context, content, emergency, indicator } = createApp(async url =>
        response(url.includes('data/outages') ? yasno : {}));
    await settle();
    const sections = content.innerHTML.split('<div class="day-section">').slice(1);
    assert.equal(sections.length, 2);
    assert.match(sections[0], /четвер, 3 грудня[\s\S]*01:00 — 02:00/);
    assert.match(sections[1], /4 грудня[\s\S]*05:00 — 06:00/);
    assert.doesNotMatch(content.innerHTML, /Лінія|03:00 — 04:00/);
    assert.equal(content.innerHTML.match(/data-freshness/g).length, 1);
    assert.equal(indicator.textContent, 'Останнє оновлення: 01.11, 08:00 (ЯСНО)');
    yasno.secondLine.today = { status: 'EmergencyShutdowns' };
    yasno.secondLine.days = [];
    const initial = content.innerHTML;
    await vm.runInContext('loadSchedule()', context);
    assert.equal(emergency.hidden, true);
    assert.equal(content.innerHTML, initial);
});
