const DATA_BASE_URL = (window.OUTAGE_DATA_BASE_URL || '').replace(/\/$/, '');
const dataUrl = path => DATA_BASE_URL ? `${DATA_BASE_URL}/${path}` : path;
const DATA_URLS = {
    yasno: 'data/outages.json',
    dtek: 'data/dtek-outages.json'
};
const DTEK_ADDRESS_URL = 'data/dtek-address.json';

let displayed;
let latestSchedule;
let yasnoEmergency = false;
const savedSchedules = {};
let refreshInProgress;
const STALE_AFTER_MS = 15 * 60 * 1000;
const updateDateFormat = new Intl.DateTimeFormat('uk-UA', {
    timeZone: 'Europe/Kyiv', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit'
});

function formatUpdateTime(value) {
    const timestamp = typeof value === 'number' ? value : Date.parse(value);
    return Number.isFinite(timestamp) ? updateDateFormat.format(timestamp) : '';
}

function renderFreshness(now = Date.now()) {
    const banner = document.getElementById('data-freshness');
    if (!banner) return;
    const messages = [];
    if (latestSchedule) {
        const updatedAt = Date.parse(latestSchedule.lastUpdate);
        if (!Number.isFinite(updatedAt)) messages.push('Час останнього оновлення невідомий.');
        else if (now - updatedAt > STALE_AFTER_MS) messages.push('Дані не оновлювалися понад 15 хвилин і можуть бути застарілими.');
    }
    banner.textContent = messages.join(' ');
    banner.hidden = messages.length === 0;
}
const FOREGROUND_CHECK_INTERVAL = 5 * 60 * 1000; // Check every 5 minutes when app is visible

function formatTime(minutes) {
    const hours = Math.floor(minutes / 60);
    const mins = minutes % 60;
    return `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}`;
}

function calculateDuration(start, end) {
    const durationMinutes = end - start;
    const hours = Math.floor(durationMinutes / 60);
    const mins = durationMinutes % 60;
    
    if (hours > 0 && mins > 0) {
        return `${hours} год ${mins} хв`;
    } else if (hours > 0) {
        return `${hours} год`;
    } else {
        return `${mins} хв`;
    }
}

function getCurrentTime() {
    const now = new Date();
    const minutes = now.getHours() * 60 + now.getMinutes();
    return minutes;
}

const dayTitleFormat = new Intl.DateTimeFormat('uk-UA', {
    timeZone: 'Europe/Kyiv', weekday: 'long', day: 'numeric', month: 'long'
});
const noSchedule = '<div class="status warning">Інформація щодо графіків відсутня</div>';

function renderIntervals(day, previous, currentMinutes) {
    if (!day.outages.length) return noSchedule;
    return day.outages.map(outage => {
        const isActive = !previous && day.isToday && currentMinutes >= outage.start && currentMinutes < outage.end;
        const activeStyle = isActive ? ' style="border-left-color: #ff6b6b; background: #fff5f5;"' : '';
        return `<div class="outage-item"${activeStyle}>
            <div class="outage-time">${isActive ? '🔴 ' : ''}${formatTime(outage.start)} — ${formatTime(outage.end)}</div>
            <div class="outage-duration">Тривалість: ${calculateDuration(outage.start, outage.end)}</div>
        </div>`;
    }).join('');
}

function providerName(source) {
    return source === 'dtek' ? 'ДТЕК' : 'ЯСНО';
}

function renderSchedule(schedule, previousSource) {
    const currentMinutes = getCurrentTime();
    const sections = (schedule?.days || [])
        .filter(day => day.isToday || day.outages.length)
        .sort((a, b) => Date.parse(a.date) - Date.parse(b.date))
        .map(day => `<h2 class="day-title">${dayTitleFormat.format(new Date(day.date))}</h2>${renderIntervals(day, previousSource, currentMinutes)}`);
    if (!sections.length) {
        sections.push(schedule ? noSchedule
            : '<div class="status warning">Не вдалося визначити графік для черги цієї адреси.</div>');
    }
    if (previousSource) {
        sections[0] = `<p class="subtitle">Попередній графік ${providerName(previousSource)}</p>` + sections[0];
    }
    sections[sections.length - 1] += '<p id="data-freshness" role="status" hidden></p>';
    return sections.map(html => `<div class="day-section">${html}</div>`).join('');
}

function formatAddressDate(value, compact = false) {
    // Both formats represent local Kyiv time, without a UTC offset.
    const timeFirst = /^(\d{2}:\d{2})(?::\d{2})? (\d{2}\.\d{2}\.\d{4})$/.exec(value);
    if (timeFirst) value = `${timeFirst[2]} ${timeFirst[1]}`;
    const match = /^(\d{2})\.(\d{2})\.(\d{4})[ T](\d{2}):(\d{2})(?::\d{2})?$/.exec(value);
    if (!match) return value;
    const [, day, month, year, hour, minute] = match;
    if (compact) return `${day}.${month} ${hour}:${minute}`;
    return `${day}.${month}.${year}, ${hour}:${minute}`;
}

function updateYasnoNoticeVisibility() {
    const dtekNotice = document.getElementById('dtek-notice');
    document.getElementById('yasno-emergency').hidden = !yasnoEmergency || !dtekNotice.hidden;
}

function renderDtekNotice(data) {
    const notice = document.getElementById('dtek-notice');
    notice.replaceChildren();
    const fields = [data?.sub_type, data?.start_date, data?.end_date];
    const hasNotice = !data?.previousAddress && fields.some(value => typeof value === 'string' && value.trim());
    notice.hidden = !hasNotice;
    updateYasnoNoticeVisibility();
    if (notice.hidden) return;

    function addLine(text, className) {
        const line = document.createElement('div');
        line.textContent = text;
        if (className) line.className = className;
        notice.append(line);
    }

    addLine('⚠️ Повідомлення від ДТЕК', 'address-notice-title');
    addLine(data.sub_type || 'Відключення електроенергії', 'address-notice-type');
    const isEmergency = /аварійн|екстрен/iu.test(data.sub_type || '');
    if (data.start_date) addLine(`Початок: ${formatAddressDate(data.start_date, isEmergency)}`);
    if (data.end_date) addLine(`Завершення: ${isEmergency ? 'орієнтовно ' : ''}${formatAddressDate(data.end_date, isEmergency)}`);
    if (data.lastUpdate) {
        const updated = data.sourceUpdate ? formatAddressDate(data.sourceUpdate, true) : formatUpdateTime(data.lastUpdate);
        if (updated) addLine(`Інформацію оновлено: ${updated}`, 'last-update');
    }
}

async function fetchData(path) {
    const response = await fetch(dataUrl(path) + '?t=' + Date.now(), { signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new Error('Failed to load ' + path);
    return response.json();
}

async function loadDtekNotice() {
    try {
        renderDtekNotice(await fetchData(DTEK_ADDRESS_URL));
    } catch (error) {
        console.error('Error loading DTEK address information:', error);
    }
}

async function loadScheduleData(source) {
    try {
        const data = await fetchData(DATA_URLS[source]);
        if (!Array.isArray(data?.days)) throw new Error('Invalid schedule');
        savedSchedules[source] = data;
    } catch (error) {
        console.error('Error loading schedule:', source, error);
    }
}

async function loadLatestSchedule() {
    await Promise.all([loadScheduleData('dtek'), loadScheduleData('yasno')]);
    const { dtek, yasno } = savedSchedules;
    const selected = selectDisplayedSchedule(dtek, yasno);
    yasnoEmergency = selected.source === 'yasno' && yasno.today?.status === 'EmergencyShutdowns';
    const previous = yasnoEmergency && previousEmergencySchedule(dtek, yasno,
        [displayed, yasno.previousSchedule], new Date());
    // Retained intervals keep their original timestamp for future comparisons.
    displayed = previous || selected;
    latestSchedule = selected.schedule;
    const { schedule } = displayed;
    const subtitle = document.getElementById('schedule-group');
    const group = String(schedule?.group ?? '').replace(/^GPV/i, '');
    subtitle.textContent = group ? `Група ${group}` : '';
    subtitle.hidden = !group;
    document.getElementById('content').innerHTML = dtek || yasno ? renderSchedule(schedule, previous?.source)
        : '<div class="error">Помилка завантаження даних. Спробуйте пізніше.</div>';
    const footer = document.getElementById('schedule-update');
    footer.hidden = !latestSchedule;
    if (latestSchedule) {
        const name = providerName(selected.source);
        const updatedAt = formatUpdateTime(latestSchedule.lastUpdate);
        footer.textContent = updatedAt
            ? `Останнє оновлення: ${updatedAt} (${name})`
            : `Час оновлення невідомий (${name})`;
    }
    renderFreshness();
    const message = document.getElementById('yasno-emergency-message');
    message.textContent = previous ? '⚠️ ЯСНО повідомляє про екстрені відключення, графіки не діють'
        : '⚠️ Екстрені відключення';
    const noticeUpdate = document.getElementById('yasno-emergency-update');
    const receivedAt = new Date(Date.parse(yasno?.lastUpdate));
    noticeUpdate.hidden = !yasnoEmergency || !Number.isFinite(receivedAt.getTime());
    if (!noticeUpdate.hidden) {
        const time = receivedAt.toLocaleTimeString('uk-UA', { timeZone: 'Europe/Kyiv', hour: '2-digit', minute: '2-digit' });
        const date = receivedAt.toLocaleDateString('uk-UA', { timeZone: 'Europe/Kyiv', day: 'numeric', month: 'long' });
        noticeUpdate.textContent = `Станом на ${time} ${date}`;
    }
    updateYasnoNoticeVisibility();
}

function loadSchedule() {
    if (!refreshInProgress) {
        refreshInProgress = Promise.all([loadLatestSchedule(), loadDtekNotice()])
            .finally(() => { refreshInProgress = null; });
    }
    return refreshInProgress;
}

loadSchedule();

// Poll for updates when app is visible
let visibilityCheckInterval;

function startVisibilityPolling() {
    if (!document.hidden) {
        visibilityCheckInterval = setInterval(() => {
            if (!document.hidden) {
                loadSchedule();
            }
        }, FOREGROUND_CHECK_INTERVAL);
    }
}

// Start/stop polling based on page visibility
document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
        clearInterval(visibilityCheckInterval);
    } else {
        loadSchedule(); // Load immediately when page becomes visible
        startVisibilityPolling();
    }
});

// Start polling if page is initially visible
startVisibilityPolling();

// Re-evaluate age even if the network is unavailable.
setInterval(() => { if (!document.hidden) renderFreshness(); }, 60 * 1000);
