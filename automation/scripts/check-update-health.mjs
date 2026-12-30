import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { assessUpdateHealth } = require('../lib/update-health.js');
const { FILES } = require('../lib/github-pipeline.js');
const { siteUrl } = require('../push-config.json');
const repo = process.env.GITHUB_REPOSITORY || 'norivka/norivka.github.io';
if (!process.env.GITHUB_TOKEN) throw new Error('GITHUB_TOKEN is required to inspect workflow runs');
async function getJson(url, headers = {}) {
    const response = await fetch(url, { headers, cache: 'no-store', signal: AbortSignal.timeout(20000) });
    if (!response.ok) throw new Error(`HTTP ${response.status} reading ${new URL(url).pathname}`);
    return response.json();
}
function annotate(level, message) {
    const escaped = message.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
    console.log(`::${level}::${escaped}`);
}
let runs;
try {
    const result = await getJson(`https://api.github.com/repos/${repo}/actions/workflows/update-outages.yml/runs?branch=main&per_page=10`, {
        Authorization: `Bearer ${process.env.GITHUB_TOKEN}`, Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2026-03-10', 'User-Agent': 'norivka-outages-health',
    });
    if (!Array.isArray(result.workflow_runs)) throw new Error('Invalid workflow runs response');
    runs = result.workflow_runs;
} catch (error) { runs = error; }
const files = {};
await Promise.all(Object.values(FILES).map(async file => {
    const url = new URL(`data/${file}`, siteUrl);
    url.searchParams.set('t', String(Date.now()));
    try { files[file] = await getJson(url); }
    catch (error) { files[file] = error; }
}));
const { errors, warnings } = assessUpdateHealth(runs, files);
for (const warning of warnings) annotate('warning', warning);
for (const error of errors) annotate('error', error);
if (errors.length || warnings.length) {
    // Pages can lag behind the checked-out commit. Keep collection diagnostics separate.
    const collection = require('../../.outage-run.json');
    for (const [key, file] of Object.entries(FILES)) {
        const error = collection.errors?.[key];
        if (error) console.log(`Collection at ${collection.checkedAt} (${file}): ${String(error).split(/[\r\n]/, 1)[0]}`);
    }
    if (errors.length) process.exitCode = 1;
} else console.log('Healthy: update dispatches and public data files are recent; no repeated run failures.');
