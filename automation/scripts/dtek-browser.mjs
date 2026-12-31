import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { randomAddresses } from '../lib/outage-address.js';

const run = promisify(execFile);

export async function fetchDtekBrowser(target = randomAddresses(1)[0], preferred = []) {
    const cwd = fileURLToPath(new URL('..', import.meta.url));
    console.log('Preparing Chromium for DTEK schedule and address');
    // Use the full browser so Chromium supplies its own User-Agent and client hints.
    await run(process.execPath, ['node_modules/playwright/cli.js', 'install', '--no-shell', 'chromium'], {
        cwd, timeout: 180000, killSignal: 'SIGKILL',
    });
    const probe = fileURLToPath(new URL('./diagnose-dtek-browser.mjs', import.meta.url));
    const command = [process.execPath, probe, '--machine', target.street, target.house, ...preferred];
    if (process.platform === 'linux' && !process.env.DISPLAY) {
        command.unshift('xvfb-run', '-a');
    }
    const [executable, ...args] = command;
    const { stdout } = await run(executable, args, {
        timeout: 150000, killSignal: 'SIGKILL', maxBuffer: 2 * 1024 * 1024,
    });
    const line = stdout.split('\n').find(line => line.startsWith('DTEK_BROWSER_RESULT='));
    if (!line) throw new Error('DTEK browser produced no report');
    const report = JSON.parse(line.slice('DTEK_BROWSER_RESULT='.length));
    if (report.listError) console.warn('DTEK proxy list unavailable:', report.listError);
    for (const attempt of report.attempts) {
        const feeds = attempt.steps.filter(step => step.ok).map(step => step.name);
        const saved = preferred.includes(attempt.proxy) ? ' (saved)' : '';
        console.log(`DTEK via ${attempt.proxy ?? 'direct'}${saved}: ${feeds.join(', ') || 'no data'}`);
    }
    return report;
}
