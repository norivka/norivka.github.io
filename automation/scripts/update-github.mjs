import { readFileSync, writeFileSync, mkdirSync, existsSync, copyFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import * as providers from '../src/providers.ts';
import { fetchDtekBrowser } from './dtek-browser.mjs';
import { updateDtekProxyHistory } from '../lib/dtek-proxies.mjs';
const require = createRequire(import.meta.url);
const { FILES, collectData, collectionFailed, reportSourceErrors, waitForPublication, notifySources } = require('../lib/github-pipeline.js');
const config = require('../push-config.json');
const [phase, statePath, sitePath] = process.argv.slice(2);
if (phase !== 'probe' && (!['fetch', 'publish', 'notify', 'verify'].includes(phase) || !statePath || !sitePath)) {
    throw new Error('Usage: update-github.mjs probe | (fetch|publish|notify|verify) STATE SITE');
}
const state = resolve(statePath ?? '.');
const site = resolve(sitePath ?? '.');
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const write = (path, data) => writeFileSync(path, JSON.stringify(data, null, 2) + '\n');
const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
function commit(dir, branch, paths, message) {
    git(dir, 'config', 'user.name', 'outages-bot');
    git(dir, 'config', 'user.email', 'outages-bot@users.noreply.github.com');
    git(dir, 'add', '--', ...paths);
    const diff = spawnSync('git', ['-C', dir, 'diff', '--cached', '--quiet']);
    if (diff.status === 0) return;
    if (diff.status !== 1) throw new Error('Could not inspect staged changes');
    git(dir, 'commit', '-m', message);
    // Never force-push. Refuse conflicts instead of replacing other changes.
    git(dir, 'pull', '--rebase', 'origin', branch);
    git(dir, 'push', 'origin', `HEAD:${branch}`);
}
function loadData(root = state) {
    return Object.fromEntries(Object.values(FILES).filter(file => existsSync(join(root, 'data', file)))
        .map(file => [file, read(join(root, 'data', file))]));
}
if (phase === 'fetch' || phase === 'probe') {
    const now = new Date();
    const historyFile = join(state, 'dtek-proxies.json');
    let history = [];
    if (phase === 'fetch' && existsSync(historyFile)) {
        try { history = updateDtekProxyHistory(read(historyFile)); }
        catch { console.warn('Could not read DTEK proxy history, starting with an empty list'); }
    }
    async function browser(target) {
        const preferred = history.slice(0, 2).map(entry => entry.proxy);
        const report = await fetchDtekBrowser(target, preferred);
        history = updateDtekProxyHistory(history, report.attempts);
        return report;
    }
    const result = await collectData(phase === 'probe' ? {} : loadData(), {
        // Uncomment both loaders to restore direct DTEK HTTP with Chromium as a fallback.
        // schedule: () => providers.fetchSchedule(now),
        // address: target => providers.fetchAddress(target),
        yasno: () => providers.fetchYasno(now),
        yasnoGroup: target => providers.fetchYasnoGroup(target),
    }, { browser });
    const run = { checkedAt: now.toISOString(), target: result.target, attempts: result.attempts,
        updated: result.updated, errors: result.errors, httpErrors: result.httpErrors, recovered: result.recovered };
    if (phase === 'probe') {
        const groups = Object.fromEntries(['address', 'yasnoGroup'].filter(key => result.updated.includes(key))
            .map(key => [key, result.data[FILES[key]].group]));
        console.log(JSON.stringify({ ...run, groups }));
        if (Object.keys(result.errors).length) process.exitCode = 1;
    } else {
        mkdirSync(join(state, 'data'), { recursive: true });
        for (const [file, data] of Object.entries(result.data)) write(join(state, 'data', file), data);
        write(join(state, 'run.json'), { ...run, notify: process.env.NOTIFY !== 'false' });
        write(historyFile, history);
        commit(state, 'outage-state', ['data', 'run.json', 'dtek-proxies.json'], 'Update collected outage data');
        console.log(JSON.stringify(run));
        reportSourceErrors(result.errors);
    }
} else if (phase === 'publish') {
    mkdirSync(join(site, 'data'), { recursive: true });
    for (const file of Object.keys(loadData())) copyFileSync(join(state, 'data', file), join(site, 'data', file));
    copyFileSync(join(state, 'run.json'), join(site, '.outage-run.json'));
    commit(site, 'main', ['data', '.outage-run.json'], 'Update outage data');
    // Branch-based Pages starts automatically when main is pushed.
    // An additional POST /pages/builds would duplicate the same deployment.
    console.log('Published outage data to main');
    if (collectionFailed(read(join(state, 'run.json')))) process.exitCode = 1;
} else {
    // Read the deployed snapshot, while acknowledgements use the latest state branch.
    if (!existsSync(join(site, '.outage-run.json'))) {
        console.log('No outage publication metadata in this deployment; skipping notifications');
        process.exit(0);
    }
    const data = loadData(site);
    const run = read(join(site, '.outage-run.json'));
    if (phase === 'notify' && run.notify === false) {
        console.log('Notifications disabled for this publication');
        process.exit(0);
    }
    let notificationErrors = {};
    if (phase === 'verify') await waitForPublication(data, config.siteUrl);
    else {
        const states = { dtek: read(join(state, 'notifications', 'dtek.json')) };
        notificationErrors = await notifySources({ data, updated: run.updated, states, config,
            apiKey: process.env.ONESIGNAL_REST_API_KEY,
            acknowledge: async (source, next) => {
                write(join(state, 'notifications', `${source}.json`), next);
                commit(state, 'outage-state', ['notifications'], `Acknowledge ${source} notification state`);
            },
        });
    }
    console.log(JSON.stringify({ publication: 'confirmed', fetchErrors: run.errors, notificationErrors }));
    // Fetch failures belong to collection; notification success is independent.
    if (Object.keys(notificationErrors).length) process.exitCode = 1;
}
