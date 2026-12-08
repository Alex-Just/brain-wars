/**
 * Brain Wars answers ingest: validate, rate-limit, and deduplicate events into D1.
 * Also generates and delivers the weekly math progress report to parents.
 * Deploy from the Cloudflare dashboard; keep the pasted copy in sync with this file.
 */

import { DEFAULT_REPORT_DAYS, generatePracticeStats, generateProgressSeries, generateWeeklySummary, renderReportHtml, sendReportEmail } from './report.mjs';

export const GAME_IDS = [
    'follow-the-leader', 'unfollow-the-leader', 'operations', 'telling-time',
    'long-division', 'long-multiplication', 'long-addition', 'long-subtraction',
    'money-problems', 'elapsed-time', 'time-calculations', 'money-calculations',
    'unit-conversions'
];

const BATCH_MAX = 200;
const BODY_MAX_BYTES = 65536;
const RATE_LIMIT = 5000;
const RATE_WINDOW_MS = 24 * 60 * 60 * 1000;
const INSERT_CHUNK = 50;
const RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
const CLEANUP_BATCH = 500;
const CLEANUP_ROUNDS = 20;
const TS_PAST_MS = 2 * 365 * 24 * 60 * 60 * 1000;
const TS_FUTURE_MS = 2 * 24 * 60 * 60 * 1000;
const ALLOWED_HOSTS = new Set(['alex-just.github.io']);

// Local development must never leave test runs in the shared table. The client
// already skips loopback pages, but an older cached copy can still post.
function isLocalHost(hostname) {
    const host = String(hostname || '').toLowerCase().replace(/\.$/, '');
    if (host === 'localhost' || host.endsWith('.localhost')) return true;
    if (host === '0.0.0.0' || host === '::1' || host === '[::1]') return true;
    return /^127(?:\.\d{1,3}){3}$/.test(host);
}

function isLocalOrigin(origin) {
    if (!origin) return false;
    try {
        return isLocalHost(new URL(origin).hostname);
    } catch {
        return false;
    }
}

// The ranges the browser preview offers, and the window each surface opens on. The
// preview opens on the last three days; the weekly email keeps its seven.
const REPORT_RANGES = [1, 3, 7, 30];
const PREVIEW_DEFAULT_DAYS = 3;
const EMAIL_DEFAULT_DAYS = DEFAULT_REPORT_DAYS;
const MAX_REPORT_DAYS = 30;

// Returns { valid, rejected } for a well-formed batch, or null for a malformed request.
export function validateEvents(events, now) {
    if (!Array.isArray(events) || events.length > BATCH_MAX) return null;
    const valid = [];
    let rejected = 0;
    for (const event of events) {
        // level is optional so queued events and older cached pages still count as
        // answers; when a client sends one it must be a real level.
        const levelOk = event && (event.level === undefined ||
            (Number.isInteger(event.level) && event.level >= 1));
        const ok = event && typeof event === 'object' && levelOk &&
            typeof event.id === 'string' && event.id.length >= 8 && event.id.length <= 64 &&
            GAME_IDS.includes(event.game) &&
            typeof event.correct === 'boolean' &&
            Number.isInteger(event.ts) && event.ts >= now - TS_PAST_MS && event.ts <= now + TS_FUTURE_MS &&
            typeof event.device === 'string' && event.device.length >= 1 && event.device.length <= 64;
        if (ok) {
            valid.push({
                id: event.id, game: event.game, correct: event.correct ? 1 : 0, ts: event.ts,
                device: event.device, level: event.level === undefined ? null : event.level
            });
        } else {
            rejected += 1;
        }
    }
    return { valid, rejected };
}

function corsHeaders(origin) {
    if (!origin) return {};
    let url;
    try {
        url = new URL(origin);
    } catch {
        return {};
    }
    const allowed = ALLOWED_HOSTS.has(url.hostname) || isLocalHost(url.hostname);
    if (!allowed) return {};
    return {
        'Access-Control-Allow-Origin': origin,
        'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization',
        'Vary': 'Origin'
    };
}

function json(body, status, headers) {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json', ...headers }
    });
}

// Returns an error response when the report token is required and wrong, else null.
function checkReportToken(request, url, env, cors) {
    if (!env?.REPORT_TOKEN) return null;
    const auth = request.headers.get('Authorization');
    const token = url.searchParams.get('token');
    if (auth === `Bearer ${env.REPORT_TOKEN}` || token === env.REPORT_TOKEN) return null;
    return json({ error: 'unauthorized' }, 401, cors);
}

// A positive whole number of days, clamped to the supported report window.
function resolveDays(raw, fallback) {
    const days = Number.parseInt(raw, 10);
    return Number.isInteger(days) && days > 0 ? Math.min(days, MAX_REPORT_DAYS) : fallback;
}

// The range tabs for the preview page. They keep the token and the device filter, so a
// click never loses access to the report.
function previewNav(url, activeDays) {
    return REPORT_RANGES.map((days) => {
        const params = new URLSearchParams();
        const token = url.searchParams.get('token');
        const device = url.searchParams.get('device');
        if (token) params.set('token', token);
        if (device) params.set('device', device);
        params.set('days', String(days));
        return { days, href: `/report/preview?${params.toString()}`, active: days === activeDays };
    });
}

async function handlePreview(url, env, cors) {
    const days = resolveDays(url.searchParams.get('days'), PREVIEW_DEFAULT_DAYS);
    const device = url.searchParams.get('device') || env?.REPORT_DEVICE || null;
    const now = Date.now();
    const [summary, progress] = await Promise.all([
        generateWeeklySummary(env.DB, { days, device, now }),
        generateProgressSeries(env.DB, { days, device, now })
    ]);
    if (url.searchParams.get('format') === 'json') {
        return json({ ...summary, progress }, 200, { ...cors, 'Cache-Control': 'no-store' });
    }
    const html = renderReportHtml(summary, { nav: previewNav(url, days), progress });
    return new Response(html, {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8', ...cors, 'Cache-Control': 'no-store' }
    });
}

async function handleSend(url, env, cors) {
    const days = resolveDays(url.searchParams.get('days'), EMAIL_DEFAULT_DAYS);
    const device = url.searchParams.get('device') || env?.REPORT_DEVICE || null;
    const summary = await generateWeeklySummary(env.DB, { days, device });
    const result = await sendReportEmail(env, summary);
    return json(result, result.ok ? 200 : 500, { ...cors, 'Cache-Control': 'no-store' });
}

// The narrow read path Challenge mode uses: aggregate counts for one device,
// no report token and no personal data. The device id is the random local value.
async function handlePractice(url, env, cors) {
    const device = url.searchParams.get('device');
    if (!device || device.length > 64) {
        return json({ error: 'invalid_device' }, 400, cors);
    }
    const days = resolveDays(url.searchParams.get('days'), 3);
    const stats = await generatePracticeStats(env.DB, { days, device });
    return json(stats, 200, { ...cors, 'Cache-Control': 'no-store' });
}

async function handleIngest(request, env, cors) {
    // Accept and drop local test runs so a cached client still clears its queue.
    if (isLocalOrigin(request.headers.get('Origin'))) {
        return json({ inserted: 0, ignored: 0, rejected: 0 }, 200, cors);
    }
    const body = await request.text();
    if (body.length > BODY_MAX_BYTES) {
        return json({ error: 'too_large' }, 400, cors);
    }
    let payload = null;
    try {
        payload = JSON.parse(body);
    } catch {
        payload = null;
    }
    const now = Date.now();
    const checked = payload && validateEvents(payload.events, now);
    if (!checked) {
        return json({ error: 'invalid' }, 400, cors);
    }

    const ip = request.headers.get('CF-Connecting-IP') || null;
    const country = request.cf?.country || null;

    if (ip) {
        const row = await env.DB.prepare(
            'SELECT COUNT(*) AS n FROM answers WHERE ip = ? AND received_at > ?'
        ).bind(ip, now - RATE_WINDOW_MS).first();
        if ((row ? row.n : 0) + checked.valid.length > RATE_LIMIT) {
            return json({ error: 'rate_limit' }, 429, cors);
        }
    }

    let inserted = 0;
    for (let start = 0; start < checked.valid.length; start += INSERT_CHUNK) {
        const chunk = checked.valid.slice(start, start + INSERT_CHUNK);
        const statements = chunk.map((event) => env.DB.prepare(
            'INSERT OR IGNORE INTO answers (id, game, correct, ts, device, level, ip, country, received_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
        ).bind(event.id, event.game, event.correct, event.ts, event.device, event.level, ip, country, now));
        const results = await env.DB.batch(statements);
        inserted += results.reduce((sum, result) => sum + (result.meta ? result.meta.changes : 0), 0);
    }

    return json({
        inserted,
        ignored: checked.valid.length - inserted,
        rejected: checked.rejected
    }, 200, cors);
}

export default {
    async fetch(request, env) {
        const cors = corsHeaders(request.headers.get('Origin') || '');
        const url = new URL(request.url);
        const route = `${request.method} ${url.pathname}`;

        if (request.method === 'OPTIONS') {
            return new Response(null, { status: 204, headers: cors });
        }

        if (route === 'GET /practice') {
            return handlePractice(url, env, cors);
        }

        if (route === 'GET /report/preview') {
            const denied = checkReportToken(request, url, env, cors);
            return denied || handlePreview(url, env, cors);
        }

        if (route === 'POST /report/send') {
            // Sending is a state-changing side effect; it must not be available
            // just because the operator left the optional preview token unset.
            if (!env?.REPORT_TOKEN) {
                return json({ error: 'send_disabled' }, 403, { ...cors, 'Cache-Control': 'no-store' });
            }
            const denied = checkReportToken(request, url, env, cors);
            return denied || handleSend(url, env, cors);
        }

        if (route === 'POST /ingest') {
            return handleIngest(request, env, cors);
        }

        return json({ error: 'not_found' }, 405, cors);
    },

    async scheduled(event, env) {
        const isWeeklyCron = event && (event.cron === '0 18 * * SUN' || event.cron === '0 18 * * 1' || event.cron === '0 18 * * 0' || event.cron === 'weekly' || event.type === 'weekly-report');

        // Retention cleanup: runs daily at 04:00 UTC or default trigger
        if (!event?.cron || event.cron === '0 4 * * *' || isWeeklyCron) {
            const cutoff = Date.now() - RETENTION_MS;
            for (let round = 0; round < CLEANUP_ROUNDS; round++) {
                const result = await env.DB.prepare(
                    'UPDATE answers SET ip = NULL WHERE id IN (SELECT id FROM answers WHERE received_at < ? AND ip IS NOT NULL LIMIT ?)'
                ).bind(cutoff, CLEANUP_BATCH).run();
                if (!result.meta || result.meta.changes < CLEANUP_BATCH) break;
            }
        }

        // Weekly progress report: runs on Sunday 18:00 UTC
        if (isWeeklyCron || (env && env.SEND_REPORT_ON_SCHEDULE === 'true')) {
            try {
                const summary = await generateWeeklySummary(env.DB, { device: env?.REPORT_DEVICE || null });
                const sendResult = await sendReportEmail(env, summary);
                console.log('Weekly report delivery result:', JSON.stringify(sendResult));
            } catch (err) {
                console.error('Failed to send weekly report:', err);
            }
        }
    }
};
