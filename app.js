const DATA_BASE_URL = (window.OUTAGE_DATA_BASE_URL || '').replace(/\/$/, '');
const dataUrl = path => DATA_BASE_URL ? `${DATA_BASE_URL}/${path}` : path;
const DATA_URLS = {
    yasno: 'data/outages.json',
    dtek: 'data/dtek-outages.json'
};
const DTEK_ADDRESS_URL = 'data/dtek-address.json';

let displayed = null;
let yasnoEmergency = false;
const savedSchedules = {};
let refreshInProgress;
const STALE_AFTER_MS = 15 * 60 * 1000;
const updateDateFormat = new Intl.DateTimeFormat('uk-UA', {
    timeZone: 'Europe/Kyiv', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit'
});

function formatUpdateTime(value) {
    const timestamp = Date.parse(value);
    return Number.isFinite(timestamp) ? updateDateFormat.format(timestamp) : '';
}

function renderFreshness(now = Date.now()) {
    const banner = document.getElementById('data-freshness');
    if (!banner) return;
    const messages = [];
    if (displayed?.schedule) {
        const timestamp = Date.parse(displayed.schedule.lastUpdate);
        if (!Number.isFinite(timestamp)) messages.push('Час останнього оновлення невідомий.');
        else if (now - timestamp > STALE_AFTER_MS) messages.push('Дані не оновлювалися понад 15 хвилин і можуть бути застарілими.');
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

function renderSchedule(content, data, previous = false) {
    
    const currentMinutes = getCurrentTime();
    const freshnessNote = '<p id="data-freshness" role="status" hidden></p>';
    const days = data?.days.filter(day => day.isToday || day.outages.length);
    let html = '';

    // Check if there's valid data to display
    if (!data) {
        html = '<div class="status warning">Не вдалося визначити графік для черги цієї адреси.</div>';
    } else if (!days.length) {
        html = `<div class="day-section"><div class="status warning">Інформація щодо графіків відсутня</div>${freshnessNote}</div>`;
    } else {
        days.forEach((day, index) => {
            const date = new Date(day.date);
            const dateStr = date.toLocaleDateString('uk-UA', {
                timeZone: 'Europe/Kyiv',
                weekday: 'long',
                day: 'numeric',
                month: 'long'
            });

            html += `<div class="day-section">`;
            html += `<div class="day-title">${dateStr}</div>`;

            if (day.outages.length === 0) {
                html += '<div class="status warning">Інформація щодо графіків відсутня</div>';
            } else {
                day.outages.forEach(outage => {
                    const isActive = !previous && day.isToday && currentMinutes >= outage.start && currentMinutes < outage.end;
                    const activeClass = isActive ? ' style="border-left-color: #ff6b6b; background: #fff5f5;"' : '';
                    
                    html += `<div class="outage-item"${activeClass}>`;
                    html += `<div class="outage-time">`;
                    if (isActive) html += '🔴 ';
                    html += `${formatTime(outage.start)} — ${formatTime(outage.end)}`;
                    html += `</div>`;
                    html += `<div class="outage-duration">Тривалість: ${calculateDuration(outage.start, outage.end)}</div>`;
                    html += `</div>`;
                });
            }

            if (index === days.length - 1) html += freshnessNote;
            html += `</div>`;
        });
    }

    content.innerHTML = html;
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
    const hasNotice = fields.some(value => typeof value === 'string' && value.trim());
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
    const previous = yasnoEmergency && previousEmergencySchedule(dtek, yasno, [displayed, yasno.previousSchedule], new Date());
    displayed = previous || selected;
    const { source, schedule } = displayed;
    const content = document.getElementById('content');
    if (!dtek && !yasno) {
        content.innerHTML = '<div class="error">Помилка завантаження даних. Спробуйте пізніше.</div>';
    } else {
        renderSchedule(content, schedule, Boolean(previous));
    }
    const footer = document.getElementById('schedule-update');
    footer.hidden = !source;
    if (source) {
        const name = source === 'dtek' ? 'ДТЕК' : 'ЯСНО';
        const updatedAt = formatUpdateTime(schedule.lastUpdate);
        footer.textContent = updatedAt
            ? `Останнє оновлення: ${updatedAt} (${name})`
            : `Час оновлення невідомий (${name})`;
    }
    renderFreshness();
    const message = document.getElementById('yasno-emergency-message');
    message.textContent = previous ? '⚠️ ЯСНО повідомляє про екстрені відключення.'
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
