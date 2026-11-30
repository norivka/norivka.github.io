function ukraineDate(date) {
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Europe/Kyiv', year: 'numeric', month: '2-digit', day: '2-digit'
    }).format(date);
}

function convertHourValueToOutage(hourValue, hourIndex) {
    // Convert hour-based values to minute-based outage intervals
    // hourIndex is 1-based (1-24 representing hours of the day)

    const hourStartMinutes = (hourIndex - 1) * 60;
    const hourEndMinutes = hourIndex * 60;
    const hourMidpoint = hourStartMinutes + 30;

    switch (hourValue) {
        case 'yes':
            return []; // No outages
        case 'no':
            return [{ start: hourStartMinutes, end: hourEndMinutes }]; // Outage for entire hour
        case 'first':
            return [{ start: hourStartMinutes, end: hourMidpoint }]; // Outage for first half hour
        case 'second':
            return [{ start: hourMidpoint, end: hourEndMinutes }]; // Outage for second half hour
        default:
            return []; // Default to no outages for unknown values
    }
}

function processDayData(gpvData, timestamp, isToday) {
    const outages = [];

    // Process each hour (1-24)
    for (let hour = 1; hour <= 24; hour++) {
        const hourValue = gpvData[hour.toString()];
        if (hourValue && hourValue !== 'yes') {
            const hourOutages = convertHourValueToOutage(hourValue, hour);
            outages.push(...hourOutages);
        }
    }

    // Merge consecutive outages
    const mergedOutages = [];
    if (outages.length > 0) {
        let current = { ...outages[0] };

        for (let i = 1; i < outages.length; i++) {
            if (outages[i].start === current.end) {
                // Consecutive outage, extend current
                current.end = outages[i].end;
            } else {
                // Non-consecutive, save current and start new
                mergedOutages.push(current);
                current = { ...outages[i] };
            }
        }
        mergedOutages.push(current); // Add the last outage
    }

    return {
        // Preserve the actual instant: Kyiv uses UTC+3 during daylight saving time.
        date: new Date(timestamp * 1000).toISOString(),
        isToday: isToday,
        outages: mergedOutages
    };
}

function yasnoDays(group) {
    return [group?.today && { ...group.today, isToday: true },
        group?.tomorrow && { ...group.tomorrow, isToday: false }]
        .filter(day => day?.status === 'ScheduleApplies')
        .map(day => ({
            date: day.date, isToday: day.isToday,
            outages: (day.slots || []).filter(slot => slot.type === 'Definite')
                .map(({ start, end }) => ({ start, end })).sort((a, b) => a.start - b.start),
        }));
}

// Keep the complete upstream schedules alongside the address-specific view used by the site and push.
function selectGroup(source, schedule, group) {
    const { schedules } = schedule;
    if (source === 'yasno') {
        const entry = group ? schedules[group] : null;
        return { ...schedule, group: entry ? group : null, days: yasnoDays(entry),
            today: entry?.today ? { date: entry.today.date, status: entry.today.status } : null };
    }

    const days = [];
    if (group) {
        const today = ukraineDate(new Date(schedule.lastUpdate));
        for (const [timestamp, groups] of Object.entries(schedules)) {
            if (Object.hasOwn(groups, group)) {
                const date = new Date(Number(timestamp) * 1000);
                days.push(processDayData(groups[group], Number(timestamp), ukraineDate(date) === today));
            }
        }
    }
    // An empty feed applies to all groups. A populated feed lacking this group is unresolved.
    return { ...schedule, group: days.length || !Object.keys(schedules).length ? group : null, days };
}

function selectDisplayedSchedule(dtek, yasno) {
    const resolved = feed => Boolean(feed?.group) && Array.isArray(feed.days);
    if (resolved(yasno)) {
        const yasnoTime = Date.parse(yasno.lastUpdate);
        const dtekTime = Date.parse(dtek?.lastUpdate);
        if (!resolved(dtek) || (Number.isFinite(yasnoTime) && (!Number.isFinite(dtekTime) || yasnoTime > dtekTime))) {
            return { source: 'yasno', schedule: yasno };
        }
    }
    if (resolved(dtek)) return { source: 'dtek', schedule: dtek };
    return { source: null, schedule: null };
}

function isEmptyEmergencySchedule(yasno) {
    return Boolean(yasno?.group) && yasno.today?.status === 'EmergencyShutdowns' &&
        !yasno.days.some(day => day.outages.length);
}

// Keep the source and timestamp of the intervals, independently of the emergency update.
function previousEmergencySchedule(dtek, yasno, history, now) {
    if (!isEmptyEmergencySchedule(yasno)) return null;
    const today = ukraineDate(now);
    let latest = null;
    for (const candidate of [{ source: 'dtek', schedule: dtek }, ...history]) {
        if (!candidate?.schedule?.group) continue;
        const { source, schedule: { group, days, lastUpdate } } = candidate;
        const feed = source === 'dtek' ? dtek : yasno;
        if (feed && group !== feed.group) continue;
        const timestamp = Date.parse(lastUpdate);
        if (!Number.isFinite(timestamp) || (latest && timestamp <= Date.parse(latest.schedule.lastUpdate))) continue;
        const remaining = [];
        for (const day of days) {
            const date = ukraineDate(new Date(day.date));
            if (date >= today && day.outages.length) remaining.push({ ...day, isToday: date === today });
        }
        if (remaining.length) latest = { source, schedule: { group, lastUpdate, days: remaining } };
    }
    return latest;
}

if (typeof module !== 'undefined') module.exports = { selectGroup, yasnoDays, selectDisplayedSchedule, previousEmergencySchedule };
