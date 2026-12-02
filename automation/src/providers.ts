import dtek from '../lib/process-dtek-data.js';
import yasno from '../lib/process-data.js';
import address from '../lib/process-dtek-address.js';

// Keep the same browser identity for the session page and its AJAX request.
const DTEK_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36';

const DTEK_PAGE = 'https://www.dtek-dnem.com.ua/ua/shutdowns/';
const YASNO = 'https://app.yasno.ua/api/blackout-service/public/shutdowns/regions/3/dsos/301/planned-outages';
const YASNO_ADDRESS = 'https://app.yasno.ua/api/blackout-service/public/shutdowns/addresses/v2/';

// Bound decoded bodies, including chunked/compressed responses.
export async function readBody(response: Response, limit = 2 * 1024 * 1024): Promise<string> {
    if (!response.body) throw new Error('Empty upstream response');
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let size = 0;
    let text = '';
    try {
        while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            size += value.byteLength;
            if (size > limit) throw new Error('Upstream response exceeds size limit');
            text += decoder.decode(value, { stream: true });
        }
        return text + decoder.decode();
    } finally {
        await reader.cancel();
    }
}

type HttpTrace = Record<string, unknown>[];

async function request(url: string, init: RequestInit = {}, trace?: HttpTrace): Promise<Response> {
    const response = await fetch(url, { ...init, signal: AbortSignal.timeout(30000) });
    if (trace) {
        const text = await readBody(response.clone());
        const headers = Object.fromEntries(new Headers(init.headers));
        for (const name of ['cookie', 'x-csrf-token']) {
            if (headers[name]) headers[name] = '[present, redacted]';
        }
        trace.push({
            url, method: init.method ?? 'GET', headers,
            form: init.body instanceof URLSearchParams ? Object.fromEntries(init.body) : null,
            status: response.status, finalUrl: response.url, redirected: response.redirected,
            contentType: response.headers.get('content-type'),
            server: response.headers.get('server'),
            cookieNames: response.headers.getSetCookie().map(value => value.split('=', 1)[0]),
            bytes: new TextEncoder().encode(text).byteLength,
            hasSchedule: /DisconSchedule\.fact\s*=/.test(text),
            hasCsrf: /name=["']csrf-token["']/.test(text),
            hasProtectionScript: /_Incapsula_Resource|challenge-platform/i.test(text),
        });
    }
    if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`Upstream HTTP ${response.status}`);
    }
    return response;
}

export async function fetchSchedule(now = new Date(), trace?: HttpTrace) {
    const html = await readBody(await request(DTEK_PAGE, { headers: { 'User-Agent': DTEK_USER_AGENT } }, trace));
    return dtek.processData(html, now);
}

export async function fetchAddress(now = new Date(), trace?: HttpTrace) {
    // A fresh cookie jar belongs to this refresh only, just as in the shell fetcher.
    const session = await request(DTEK_PAGE, { headers: { 'User-Agent': DTEK_USER_AGENT } }, trace);
    const cookies = session.headers.getSetCookie().map(cookie => cookie.split(';', 1)[0]).join('; ');
    const html = await readBody(session);
    const csrf = address.extractCsrfHeader(html).slice('X-CSRF-Token: '.length);
    const body = new URLSearchParams({
        method: 'getHomeNum',
        'data[0][name]': 'city', 'data[0][value]': 'с. Любимівка',
        'data[1][name]': 'street', 'data[1][value]': 'вул. Центральна',
        'data[2][name]': 'updateFact', 'data[2][value]': address.formatUpdateFact(now),
    });
    const response = await request('https://www.dtek-dnem.com.ua/ua/ajax', {
        method: 'POST', body,
        headers: {
            'User-Agent': DTEK_USER_AGENT,
            Cookie: cookies, 'X-CSRF-Token': csrf,
            Referer: DTEK_PAGE, Origin: 'https://www.dtek-dnem.com.ua',
            'X-Requested-With': 'XMLHttpRequest', Accept: 'application/json',
        },
    }, trace);
    return address.processAddressData(JSON.parse(await readBody(response)), now);
}

export async function fetchYasno(now = new Date()) {
    const response = await request(YASNO, { headers: { Accept: 'application/json' } });
    const text = await readBody(response);
    if (!text.trimStart().startsWith('{')) throw new Error('Yasno returned non-JSON data (possible protection page)');
    return yasno.processYasnoData(JSON.parse(text), now);
}

async function yasnoAddressLookup(path: string, params: Record<string, string>) {
    const url = new URL(path, YASNO_ADDRESS);
    url.search = new URLSearchParams({ regionId: '3', dsoId: '301', ...params }).toString();
    const response = await request(url.href, { headers: { Accept: 'application/json' } });
    return JSON.parse(await readBody(response));
}

async function yasnoAddressId(path: string, value: string, parent: Record<string, string> = {}) {
    const entries = await yasnoAddressLookup(path, { ...parent, query: value });
    const matches = Array.isArray(entries) ? entries.filter(entry => entry?.value === value) : [];
    if (matches.length !== 1 || !Number.isSafeInteger(matches[0].id) || matches[0].id <= 0) {
        throw new Error(`Cannot resolve a unique Yasno address ID in ${path} for "${value}"`);
    }
    return String(matches[0].id);
}

async function yasnoLineGroup(cityId: string, streetId: string, house: string) {
    const houseId = await yasnoAddressId('houses', house, { cityId, streetId });
    const { group, subgroup } = await yasnoAddressLookup('group', { cityId, streetId, houseId });
    if (![group, subgroup].every(n => Number.isSafeInteger(n) && n > 0)) {
        throw new Error('Invalid Yasno address group');
    }
    return `${group}.${subgroup}`;
}

export async function fetchYasnoGroup(now = new Date()) {
    const cityId = await yasnoAddressId('cities', 'с. Любимівка');
    const streetId = await yasnoAddressId('streets', 'вул. Центральна', { cityId });
    const [group, secondGroup] = await Promise.all([
        yasnoLineGroup(cityId, streetId, '1 ввод 1'),
        yasnoLineGroup(cityId, streetId, '1 ввод 2'),
    ]);
    return { group, secondGroup, lastUpdate: now.toISOString() };
}

// Runs the production HTTP providers without storage, notifications or browser fallback.
// The same module is imported directly by Node on the GitHub runner.
export async function diagnoseDtek(now = new Date()) {
    const steps = [];
    for (const [name, load] of [['schedule', fetchSchedule], ['address', fetchAddress]] as const) {
        const requests: HttpTrace = [];
        try {
            const data = await load(now, requests);
            steps.push({ name, ok: true, requests, data });
        } catch (error) {
            steps.push({ name, ok: false, requests,
                error: error instanceof Error ? error.message : 'Request failed' });
        }
    }
    return { checkedAt: now.toISOString(), steps };
}
