import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { randomAddresses } from '../lib/outage-address.js';

const run = promisify(execFile);

export async function fetchDtekBrowser(target = randomAddresses(1)[0]) {
    const cwd = fileURLToPath(new URL('..', import.meta.url));
    console.log('Preparing Chromium for DTEK schedule and address');
    // ubuntu-24.04 hosted runners already have the Chromium runtime libraries.
    // Avoid apt/font downloads on every refresh; only the headless binary is needed.
    await run(process.execPath, ['node_modules/playwright/cli.js', 'install', '--only-shell', 'chromium'], {
        cwd, timeout: 180000, killSignal: 'SIGKILL',
    });
    const probe = fileURLToPath(new URL('./diagnose-dtek-browser.mjs', import.meta.url));
    const { stdout } = await run(process.execPath, [probe, '--machine', target.street, target.house], {
        timeout: 150000, killSignal: 'SIGKILL', maxBuffer: 2 * 1024 * 1024,
    });
    const line = stdout.split('\n').find(line => line.startsWith('DTEK_BROWSER_RESULT='));
    if (!line) throw new Error('DTEK browser produced no report');
    return JSON.parse(line.slice('DTEK_BROWSER_RESULT='.length));
}
