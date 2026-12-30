const { FILES } = require('./github-pipeline');

const MAX_AGE_MS = 20 * 60 * 1000;
const PROVIDERS = [
    ['DTEK', FILES.schedule, FILES.address],
    ['Yasno', FILES.yasno, FILES.yasnoGroup],
];

function fileIssue(file, value, now) {
    if (value instanceof Error) return `${file}: ${value.message}`;
    const updated = Date.parse(value?.lastUpdate);
    if (!Number.isFinite(updated)) return `${file}: missing or invalid lastUpdate.`;
    if (updated > now + 60000) return `${file}: lastUpdate is in the future (${new Date(updated).toISOString()}).`;
    if (now - updated > MAX_AGE_MS) {
        return `${file}: public data is more than 20 minutes old. Last successful fetch at ${new Date(updated).toISOString()}.`;
    }
    if (value.previousAddress) return `${file}: data belongs to a previous address.`;
    if (!value.group) return `${file}: unresolved group.`;
}

function assessUpdateHealth(runs, files, now = Date.now()) {
    const errors = [];
    const warnings = [];
    if (runs instanceof Error) {
        errors.push(`Cannot check update runs: ${runs.message}`);
    } else {
        const created = Date.parse(runs[0]?.created_at);
        if (!Number.isFinite(created) || now - created > MAX_AGE_MS) {
            errors.push('No update workflow started in the last 20 minutes; check the Worker cron and GitHub token.');
        }
        const completed = runs.filter(run => run.status === 'completed').slice(0, 3);
        if (completed.length === 3 && completed.every(run => run.conclusion !== 'success')) {
            errors.push('The last three completed update runs were unsuccessful.');
        }
    }

    const issues = [];
    for (const [name, schedule, address] of PROVIDERS) {
        const problems = [schedule, address].map(file => fileIssue(file, files[file], now)).filter(Boolean);
        if (!problems.length && !Array.isArray(files[schedule].days)) {
            problems.push(`${schedule}: missing days array.`);
        }
        if (problems.length) issues.push(`${name}: ${problems.join(' ')}`);
    }
    if (issues.length === PROVIDERS.length) errors.push(...issues);
    else warnings.push(...issues);
    return { errors, warnings };
}

module.exports = { assessUpdateHealth };
