'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

// Float results get a tolerance; exact equality is fragile (Sonar S1244).
const CLOSE_ENOUGH = 1e-9;
function assertClose(actual, expected, message) {
    assert.ok(
        Math.abs(actual - expected) <= CLOSE_ENOUGH,
        message || `expected ${actual} to be within ${CLOSE_ENOUGH} of ${expected}`
    );
}

let passed = 0;
function check(name, fn) {
    try {
        fn();
        passed++;
        console.log('  ok - ' + name);
    } catch (error) {
        console.error('  FAIL - ' + name);
        throw error;
    }
}

const Analytics = require('./analytics.js');

console.log('analytics client core');

check('buildEvent shapes an event with its level', () => {
    const event = Analytics.buildEvent('time-calculations', true, 1791700000000, 'dev-1', 12);
    assert.strictEqual(event.game, 'time-calculations');
    assert.strictEqual(event.correct, true);
    assert.strictEqual(event.ts, 1791700000000);
    assert.strictEqual(event.device, 'dev-1');
    assert.strictEqual(event.level, 12);
    assert.ok(typeof event.id === 'string' && event.id.length >= 8);
});

check('buildEvent leaves the level off when it is unknown or unusable', () => {
    const missing = Analytics.buildEvent('time-calculations', true, 1791700000000, 'dev-1');
    assert.ok(!('level' in missing), 'a missing level must not become a field');
    const zero = Analytics.buildEvent('time-calculations', true, 1791700000000, 'dev-1', 0);
    assert.ok(!('level' in zero), 'a zero level is not a real level');
    const fractional = Analytics.buildEvent('time-calculations', true, 1791700000000, 'dev-1', 1.5);
    assert.ok(!('level' in fractional), 'a fractional level is not a real level');
});

check('getDeviceId persists one id and returns the same value', () => {
    const store = new Map();
    globalThis.localStorage = {
        getItem: (key) => (store.has(key) ? store.get(key) : null),
        setItem: (key, value) => store.set(key, String(value))
    };
    try {
        const first = Analytics.getDeviceId();
        assert.ok(typeof first === 'string' && first.length > 0);
        assert.strictEqual(Analytics.getDeviceId(), first);
        assert.strictEqual(store.get('brain_wars_device'), first);
    } finally {
        delete globalThis.localStorage;
    }
});

check('analytics skips local development and non-web hosts', () => {
    ['localhost', 'LOCALHOST', 'localhost.', 'games.localhost', '127.0.0.1', '127.9.9.9',
        '::1', '[::1]', '0.0.0.0'].forEach((hostname) => {
        assert.strictEqual(Analytics.isLocalHost(hostname), true, `${hostname} must count as local`);
        assert.strictEqual(Analytics.shouldTrack({ protocol: 'http:', hostname }), false, `${hostname} must not be tracked`);
    });
    assert.strictEqual(Analytics.isLocalHost('localhost.example.com'), false);
    assert.strictEqual(Analytics.isLocalHost('192.168.1.20'), false);
    assert.strictEqual(Analytics.shouldTrack({ protocol: 'https:', hostname: 'alex-just.github.io' }), true);
    assert.strictEqual(Analytics.shouldTrack({ protocol: 'http:', hostname: '192.168.1.20' }), true);
    assert.strictEqual(Analytics.shouldTrack({ protocol: 'file:', hostname: '' }), false);
    assert.strictEqual(Analytics.shouldTrack(null), false);
});

check('recordAnswer does nothing without a web location', () => {
    assert.strictEqual(Analytics.recordAnswer('operations', true), false);
});

check('the browser reports graded answers instead of watching DOM signals', () => {
    const source = fs.readFileSync(path.join(__dirname, 'analytics.js'), 'utf8');
    assert.ok(source.includes('recordAnswer'), 'analytics.js must expose recordAnswer');
    assert.ok(!source.includes('MutationObserver'), 'the DOM observer must be gone');
    assert.ok(!source.includes('risingEdges'), 'round-level edge capture must be gone');
});

check('enqueue appends and drops the oldest beyond the cap', () => {
    let queue = [];
    for (let i = 0; i < 5; i++) queue = Analytics.enqueue(queue, { id: 'e' + i }, 3);
    assert.deepStrictEqual(queue.map((event) => event.id), ['e2', 'e3', 'e4']);
});

check('takeBatch returns the first events only', () => {
    const queue = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
    assert.deepStrictEqual(Analytics.takeBatch(queue, 2).map((event) => event.id), ['a', 'b']);
});

check('ack removes exactly the sent ids', () => {
    const queue = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
    assert.deepStrictEqual(Analytics.ack(queue, ['a', 'c']).map((event) => event.id), ['b']);
});

check('classifyResponse maps statuses', () => {
    assert.strictEqual(Analytics.classifyResponse(200), 'ok');
    assert.strictEqual(Analytics.classifyResponse(0), 'transient');
    assert.strictEqual(Analytics.classifyResponse(408), 'transient');
    assert.strictEqual(Analytics.classifyResponse(429), 'transient');
    assert.strictEqual(Analytics.classifyResponse(500), 'transient');
    assert.strictEqual(Analytics.classifyResponse(400), 'permanent');
});

check('nextBackoff doubles to a five minute cap', () => {
    assert.strictEqual(Analytics.nextBackoff(0), 30000);
    assert.strictEqual(Analytics.nextBackoff(30000), 60000);
    assert.strictEqual(Analytics.nextBackoff(240000), 300000);
    assert.strictEqual(Analytics.nextBackoff(300000), 300000);
});

check('flushOnce acks a successful batch', async () => {
    const queue = [{ id: 'a' }, { id: 'b' }];
    const result = await Analytics.flushOnce(queue, async () => 200, { backoff: 0, nextTryAt: 0, permanentTries: 0 }, 1000);
    assert.deepStrictEqual(result.queue, []);
    assert.strictEqual(result.backoff, 0);
    assert.strictEqual(result.nextTryAt, 0);
});

check('flushOnce keeps a batch after a transient failure and backs off', async () => {
    const queue = [{ id: 'a' }];
    const result = await Analytics.flushOnce(queue, async () => 500, { backoff: 0, nextTryAt: 0, permanentTries: 0 }, 1000);
    assert.deepStrictEqual(result.queue, queue);
    assert.strictEqual(result.backoff, 30000);
    assert.strictEqual(result.nextTryAt, 31000);
});

check('flushOnce drops the head batch after three permanent failures', async () => {
    const queue = [{ id: 'a' }];
    const post = async () => 400;
    let state = { backoff: 0, nextTryAt: 0, permanentTries: 0 };
    state = await Analytics.flushOnce(queue, post, state, 1000);
    assert.deepStrictEqual(state.queue, queue);
    state = await Analytics.flushOnce(state.queue, post, state, 2000);
    assert.deepStrictEqual(state.queue, queue);
    state = await Analytics.flushOnce(state.queue, post, state, 3000);
    assert.deepStrictEqual(state.queue, []);
});

check('a network error counts as a transient failure', async () => {
    const queue = [{ id: 'a' }];
    const result = await Analytics.flushOnce(queue, async () => { throw new Error('offline'); }, { backoff: 0, nextTryAt: 0, permanentTries: 0 }, 1000);
    assert.deepStrictEqual(result.queue, queue);
    assert.strictEqual(result.backoff, 30000);
});

check('reconcileQueue keeps events captured during the send', () => {
    const snapshot = [{ id: 'a' }, { id: 'b' }];
    const live = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
    const acked = Analytics.ack(snapshot, ['a', 'b']);
    assert.deepStrictEqual(Analytics.reconcileQueue(live, snapshot, acked), [{ id: 'c' }]);
});

check('reconcileQueue keeps the live queue when the send fails', () => {
    const snapshot = [{ id: 'a' }];
    const live = [{ id: 'a' }, { id: 'c' }];
    assert.deepStrictEqual(Analytics.reconcileQueue(live, snapshot, snapshot), [{ id: 'a' }, { id: 'c' }]);
});

check('the worker guide documents the live ingest and the rate limit', () => {
    const readme = fs.readFileSync(path.join(__dirname, 'analytics-worker', 'README.md'), 'utf8');
    assert.ok(readme.includes('https://brain-wars-answers.alex-just.workers.dev/ingest'), 'the guide names the live ingest URL');
    assert.ok(readme.includes('received_at'), 'the count uses received_at');
    assert.ok(readme.includes('wrangler deploy'), 'deploy uses Wrangler');
    // The guide names the current service worker version; read it from sw.js so the
    // two never drift when VERSION is bumped.
    const version = fs.readFileSync(path.join(__dirname, 'sw.js'), 'utf8').match(/const VERSION = '([^']+)'/);
    assert.ok(version, 'sw.js must define VERSION');
    assert.ok(readme.includes(version[1]), `the guide names the current service worker version (${version[1]})`);
    assert.ok(!readme.includes('"ts":0'), 'ts 0 is outside the validation window');
});

const Games = require('./games.js');
const ColumnGame = require('./column-game.js');

// A rejected run exits like a failed test: the promise chain below ends in .catch,
// and any stray rejection is caught by the handler.
process.on('unhandledRejection', (error) => {
    console.error(error);
    process.exit(1);
});

async function runAsyncTests() {
    const Worker = await import('./analytics-worker/worker.mjs');
    const Report = await import('./analytics-worker/report.mjs');
    const NOW = 1791700000000;
    const DAY = 24 * 60 * 60 * 1000;

    async function checkAsync(name, fn) {
        try {
            await fn();
            passed++;
            console.log('  ok - ' + name);
        } catch (error) {
            console.error('  FAIL - ' + name);
            throw error;
        }
    }

    console.log('analytics reporter');
    await checkAsync('the shared column submit reports both outcomes with the level', async () => {
        const calls = [];
        const previous = globalThis.BrainWarsChallenge;
        globalThis.BrainWarsChallenge = { noteAnswer: (ok, level) => calls.push([ok, level]) };
        try {
            await ColumnGame.submitCurrentInput({
                state: { level: 6, currentInput: '12', expectedAnswer: '12' },
                hooks: { handleCorrectInput() {}, handleWrongInput() {} }
            });
            await ColumnGame.submitCurrentInput({
                state: { level: 9, currentInput: '7', expectedAnswer: '8' },
                hooks: { handleCorrectInput() {}, handleWrongInput() {} }
            });
        } finally {
            if (previous === undefined) delete globalThis.BrainWarsChallenge;
            else globalThis.BrainWarsChallenge = previous;
        }
        assert.deepStrictEqual(calls, [[true, 6], [false, 9]]);
    });

    await checkAsync('a reporter queues and flushes every graded answer', async () => {
        const store = new Map();
        const storage = {
            getItem: (key) => (store.has(key) ? store.get(key) : null),
            setItem: (key, value) => store.set(key, String(value))
        };
        const posted = [];
        const reporter = Analytics.createReporter({
            storage,
            device: 'dev-reporter',
            now: () => NOW,
            post: async (batch) => { posted.push(batch); return 200; }
        });
        reporter.start();
        reporter.record('operations', true, 5);
        reporter.record('operations', false);
        await reporter.flush();
        assert.strictEqual(posted.length, 1);
        assert.deepStrictEqual(
            posted[0].map((event) => [event.game, event.correct, event.device, event.level]),
            [['operations', true, 'dev-reporter', 5], ['operations', false, 'dev-reporter', undefined]]
        );
        assert.strictEqual(store.get('brain_wars_answers'), '[]');
    });

    console.log('analytics worker');

    const validEvent = (overrides) => ({
        id: 'e-0123456789', game: 'time-calculations', correct: true, ts: NOW, device: 'dev-1', level: 7,
        ...overrides
    });

    await checkAsync('GAME_IDS matches the registry ids', () => {
        const compareStrings = (a, b) => a.localeCompare(b);
        const expected = Games.all().map((game) => game.id)
            .concat(['follow-the-leader', 'unfollow-the-leader']).sort(compareStrings);
        assert.deepStrictEqual([...Worker.GAME_IDS].sort(compareStrings), expected);
    });

    await checkAsync('every game id has skill info for the weekly report', () => {
        Worker.GAME_IDS.forEach((id) => {
            const info = Report.SKILL_INFO[id];
            assert.ok(info, `SKILL_INFO is missing ${id}`);
            assert.ok(info.name && info.skill && info.tip, `${id} needs a name, a skill and a tip`);
        });
        Object.keys(Report.SKILL_INFO).forEach((id) => {
            assert.ok(Worker.GAME_IDS.includes(id), `SKILL_INFO has an unknown game ${id}`);
        });
    });

    await checkAsync('the schema and its migration carry the answer level', () => {
        const schema = fs.readFileSync(path.join(__dirname, 'analytics-worker', 'schema.sql'), 'utf8');
        assert.ok(/\blevel\s+INTEGER\b/.test(schema), 'schema.sql must define the level column');
        const migration = fs.readFileSync(
            path.join(__dirname, 'analytics-worker', 'migrations', '0001-add-answer-level.sql'),
            'utf8'
        );
        assert.ok(
            migration.includes('ALTER TABLE answers ADD COLUMN level INTEGER'),
            'the migration must add the column to existing databases'
        );
    });

    await checkAsync('the worker guide runs the level migration before deploying', () => {
        const readme = fs.readFileSync(path.join(__dirname, 'analytics-worker', 'README.md'), 'utf8');
        assert.ok(readme.includes('0001-add-answer-level.sql'), 'the guide must name the migration');
    });

    await checkAsync('validateEvents accepts a valid event', () => {
        const result = Worker.validateEvents([validEvent()], NOW);
        assert.strictEqual(result.valid.length, 1);
        assert.strictEqual(result.rejected, 0);
        assert.deepStrictEqual(result.valid[0], {
            id: 'e-0123456789', game: 'time-calculations', correct: 1, ts: NOW, device: 'dev-1', level: 7
        });
    });

    await checkAsync('validateEvents accepts an answer without a level from an older client', () => {
        const result = Worker.validateEvents([validEvent({ level: undefined })], NOW);
        assert.strictEqual(result.valid.length, 1);
        assert.strictEqual(result.valid[0].level, null, 'an absent level must be stored as unknown');
    });

    await checkAsync('validateEvents rejects bad fields and counts them', () => {
        const result = Worker.validateEvents([
            validEvent(),
            validEvent({ id: 'short' }),
            validEvent({ game: 'not-a-game' }),
            validEvent({ correct: 'yes' }),
            validEvent({ ts: NOW + 3 * DAY }),
            validEvent({ ts: NOW - 3 * 365 * DAY }),
            validEvent({ device: '' }),
            validEvent({ level: 0 }),
            validEvent({ level: -2 }),
            validEvent({ level: 2.5 }),
            validEvent({ level: '7' }),
            validEvent({ level: null }),
            null
        ], NOW);
        assert.strictEqual(result.valid.length, 1);
        assert.strictEqual(result.rejected, 12);
    });

    await checkAsync('validateEvents rejects malformed batches', () => {
        assert.strictEqual(Worker.validateEvents('nope', NOW), null);
        assert.strictEqual(Worker.validateEvents(new Array(201).fill(validEvent()), NOW), null);
    });

    const stubRequest = ({ method = 'POST', path = '/ingest', origin, body = '', cf, ip, headers = {} }) => ({
        method,
        url: 'https://worker.example' + path,
        headers: new Headers(Object.assign(
            origin ? { Origin: origin } : {},
            ip ? { 'CF-Connecting-IP': ip } : {},
            headers
        )),
        cf,
        text: async () => body
    });

    const stubDB = ({ count = 0, changes = 1, totalsRow = null, gamesRows = [], progressRows = [] } = {}) => {
        const log = { inserts: [], updates: [], batches: [] };
        return {
            log,
            prepare(sql) {
                return {
                    bind(...values) {
                        return {
                            sql,
                            values,
                            first: async () => {
                                if (sql.includes('COUNT(*) AS n FROM answers WHERE ip = ?')) return { n: count };
                                if (sql.includes('COUNT(*) AS total')) return totalsRow || { total: 0, correct_count: 0, wrong_count: 0, active_days: 0, device_count: 0 };
                                return { n: count };
                            },
                            all: async () => {
                                if (sql.includes('GROUP BY game, bucket')) return { results: progressRows };
                                if (sql.includes('GROUP BY game')) return { results: gamesRows };
                                return { results: [] };
                            },
                            run: async () => {
                                log.updates.push({ sql, values });
                                return { meta: { changes } };
                            }
                        };
                    }
                };
            },
            async batch(statements) {
                log.batches.push(statements);
                statements.forEach((statement) => {
                    log.inserts.push(statement);
                });
                return statements.map(() => ({ meta: { changes } }));
            }
        };
    };

    const batchBody = (events) => JSON.stringify({ events });

    await checkAsync('fetch inserts a valid batch with server fields', async () => {
        const db = stubDB();
        const response = await Worker.default.fetch(
            stubRequest({ origin: 'https://alex-just.github.io', ip: '203.0.113.7', cf: { country: 'ES' }, body: batchBody([validEvent()]) }),
            { DB: db }
        );
        assert.strictEqual(response.status, 200);
        assert.deepStrictEqual(await response.json(), { inserted: 1, ignored: 0, rejected: 0 });
        assert.strictEqual(db.log.inserts.length, 1);
        const statement = db.log.inserts[0];
        assert.ok(statement.sql.includes('INSERT OR IGNORE INTO answers'));
        assert.deepStrictEqual(statement.values.slice(0, 6), ['e-0123456789', 'time-calculations', 1, NOW, 'dev-1', 7]);
        assert.strictEqual(statement.values[6], '203.0.113.7');
        assert.strictEqual(statement.values[7], 'ES');
        assert.ok(Number.isInteger(statement.values[8]));
    });

    await checkAsync('fetch counts ignored rows from meta.changes', async () => {
        const db = stubDB({ changes: 0 });
        const response = await Worker.default.fetch(
            stubRequest({ body: batchBody([validEvent()]) }),
            { DB: db }
        );
        assert.deepStrictEqual(await response.json(), { inserted: 0, ignored: 1, rejected: 0 });
    });

    await checkAsync('fetch drops invalid events without failing the batch', async () => {
        const db = stubDB();
        const response = await Worker.default.fetch(
            stubRequest({ body: batchBody([validEvent(), validEvent({ game: 'nope' })]) }),
            { DB: db }
        );
        assert.deepStrictEqual(await response.json(), { inserted: 1, ignored: 0, rejected: 1 });
    });

    await checkAsync('fetch chunks large batches', async () => {
        const db = stubDB();
        const events = Array.from({ length: 120 }, (_, index) => validEvent({ id: 'e-01234567' + String(index).padStart(2, '0') }));
        const response = await Worker.default.fetch(stubRequest({ body: batchBody(events) }), { DB: db });
        assert.strictEqual((await response.json()).inserted, 120);
        assert.strictEqual(db.log.inserts.length, 120);
        assert.strictEqual(db.log.batches.length, 3); // 50 + 50 + 20
    });

    await checkAsync('fetch rejects malformed requests', async () => {
        const db = stubDB();
        assert.strictEqual((await Worker.default.fetch(stubRequest({ body: 'not json' }), { DB: db })).status, 400);
        assert.strictEqual((await Worker.default.fetch(stubRequest({ body: batchBody(new Array(201).fill(validEvent())) }), { DB: db })).status, 400);
        assert.strictEqual((await Worker.default.fetch(stubRequest({ body: 'x'.repeat(70000) }), { DB: db })).status, 400);
    });

    await checkAsync('fetch rejects other routes and methods', async () => {
        const db = stubDB();
        assert.strictEqual((await Worker.default.fetch(stubRequest({ method: 'GET', path: '/ingest' }), { DB: db })).status, 405);
        assert.strictEqual((await Worker.default.fetch(stubRequest({ path: '/other' }), { DB: db })).status, 405);
    });

    await checkAsync('fetch ignores local development origins', async () => {
        const db = stubDB();
        for (const origin of ['http://localhost:8765', 'http://127.0.0.1:8765', 'http://[::1]:8765', 'http://app.localhost']) {
            const response = await Worker.default.fetch(
                stubRequest({ origin, body: batchBody([validEvent()]) }),
                { DB: db }
            );
            assert.strictEqual(response.status, 200, `${origin} must be accepted and dropped`);
            assert.deepStrictEqual(await response.json(), { inserted: 0, ignored: 0, rejected: 0 });
        }
        assert.strictEqual(db.log.inserts.length, 0, 'local events must never reach the database');
        assert.strictEqual(db.log.batches.length, 0);
    });

    await checkAsync('fetch rate-limits by server-side arrival', async () => {
        const db = stubDB({ count: 5000 });
        const response = await Worker.default.fetch(
            stubRequest({ ip: '203.0.113.7', body: batchBody([validEvent()]) }),
            { DB: db }
        );
        assert.strictEqual(response.status, 429);
        assert.strictEqual(db.log.inserts.length, 0);
    });

    await checkAsync('fetch answers OPTIONS and scopes CORS to allowed origins', async () => {
        const db = stubDB();
        const preflight = await Worker.default.fetch(stubRequest({ method: 'OPTIONS', origin: 'https://alex-just.github.io' }), { DB: db });
        assert.strictEqual(preflight.status, 204);
        assert.strictEqual(preflight.headers.get('Access-Control-Allow-Origin'), 'https://alex-just.github.io');

        const evil = await Worker.default.fetch(stubRequest({ origin: 'https://localhost.evil.com', body: batchBody([]) }), { DB: db });
        assert.strictEqual(evil.headers.get('Access-Control-Allow-Origin'), null);

        const local = await Worker.default.fetch(stubRequest({ method: 'OPTIONS', origin: 'http://localhost:8765' }), { DB: db });
        assert.strictEqual(local.status, 204);
        assert.strictEqual(local.headers.get('Access-Control-Allow-Origin'), 'http://localhost:8765');
    });

    await checkAsync('scheduled clears old IPs in bounded batches', async () => {
        const db = stubDB({ changes: 1 });
        await Worker.default.scheduled({}, { DB: db }, {});
        assert.strictEqual(db.log.updates.length, 1);
        const statement = db.log.updates[0];
        assert.ok(statement.sql.includes('UPDATE answers SET ip = NULL'));
        const cutoff = statement.values[0];
        const now = Date.now();
        assert.ok(cutoff <= now - 90 * 24 * 60 * 60 * 1000 && cutoff >= now - 90 * 24 * 60 * 60 * 1000 - 5000);
        assert.strictEqual(statement.values[1], 500);
    });

    console.log('weekly email reporter');

    await checkAsync('progress buckets follow the selected range', () => {
        assert.strictEqual(Report.bucketMsForDays(1), 60 * 60 * 1000);
        assert.strictEqual(Report.bucketMsForDays(3), 3 * 60 * 60 * 1000);
        assert.strictEqual(Report.bucketMsForDays(7), DAY);
        assert.strictEqual(Report.bucketMsForDays(30), DAY);
    });

    await checkAsync('generateProgressSeries fills every bucket and computes per-game accuracy', async () => {
        const progressNow = Date.UTC(2026, 9, 11); // midnight UTC keeps the buckets predictable
        const hour = 60 * 60 * 1000;
        const firstHour = progressNow / hour - 24;
        const db = stubDB({
            progressRows: [
                { game: 'unit-conversions', bucket: firstHour, total: 4, correct_count: 1 },
                { game: 'unit-conversions', bucket: firstHour + 12, total: 5, correct_count: 4 },
                { game: 'operations', bucket: firstHour + 23, total: 2, correct_count: 2 }
            ]
        });
        const progress = await Report.generateProgressSeries(db, { now: progressNow, days: 1 });
        assert.strictEqual(progress.bucketMs, hour);
        assert.strictEqual(progress.buckets.length, 24);
        assert.strictEqual(progress.buckets[0].start, firstHour * hour);
        assert.strictEqual(progress.games.length, 2);
        const unit = progress.games.find((game) => game.game === 'unit-conversions');
        assert.strictEqual(unit.name, 'Unit Conversions');
        assert.match(unit.color, /^#[0-9a-f]{6}$/i);
        assert.strictEqual(unit.total, 9);
        assert.strictEqual(unit.correct, 5);
        assertClose(unit.accuracyPct, 55.6, 'accuracy should be five of nine attempts rounded to one decimal');
        assert.strictEqual(unit.points.length, 24);
        assert.strictEqual(unit.points[0].accuracyPct, 25);
        assert.strictEqual(unit.points[1], null);
        assert.strictEqual(unit.points[12].accuracyPct, 80);
        assert.strictEqual(progress.games[0].game, 'unit-conversions', 'games sort by attempts');
    });

    await checkAsync('every game has a distinct progress colour', async () => {
        const progressNow = Date.UTC(2026, 9, 11);
        const hour = 60 * 60 * 1000;
        const bucket = progressNow / hour - 1;
        const progressRows = Worker.GAME_IDS.map((game) => ({
            game, bucket, total: 1, correct_count: 1
        }));
        const progress = await Report.generateProgressSeries(stubDB({ progressRows }), { now: progressNow, days: 1 });
        const colors = progress.games.map((game) => game.color);
        assert.strictEqual(progress.games.length, Worker.GAME_IDS.length);
        assert.strictEqual(new Set(colors).size, Worker.GAME_IDS.length, 'colours must be unique');
        assert.ok(!colors.includes('#64748b'), 'no game falls back to grey');
    });

    await checkAsync('every game has a distinct dark-mode colour', () => {
        const html = Report.renderReportHtml({
            period: { days: 7, sinceFormatted: 'Oct 26, 2026', nowFormatted: 'Nov 2, 2026' },
            total: 0, correct: 0, wrong: 0, accuracyPct: 0, activeDays: 0,
            topPractice: [], mastered: [], games: []
        }, { nav: [{ days: 7, href: '/report/preview?days=7', active: true }] });
        const darkCss = html.slice(html.indexOf('@media (prefers-color-scheme: dark)'));
        const root = darkCss.match(/:root \{([^}]*)\}/);
        assert.ok(root, 'the dark theme defines its variables');
        const vars = [...root[1].matchAll(/--pw-([a-z-]+): (#[0-9a-f]{6})/g)]
            .map((match) => [match[1], match[2]]);
        assert.strictEqual(vars.length, Worker.GAME_IDS.length);
        assert.strictEqual(new Set(vars.map(([, color]) => color)).size, Worker.GAME_IDS.length, 'dark colours must be unique');
        Worker.GAME_IDS.forEach((game) => {
            assert.ok(vars.some(([id]) => id === game), `${game} needs a dark colour`);
        });
    });

    await checkAsync('progress buckets carry short labels for the chart', async () => {
        const progressNow = Date.UTC(2026, 9, 11); // midnight UTC
        const week = await Report.generateProgressSeries(stubDB(), { now: progressNow, days: 7 });
        assert.strictEqual(week.buckets.length, 7);
        assert.strictEqual(week.buckets[6].label, 'Oct 10');
        const day = await Report.generateProgressSeries(stubDB(), { now: progressNow, days: 1 });
        assert.strictEqual(day.buckets.length, 24);
        assert.strictEqual(day.buckets[23].label, '23:00');
        const threeDays = await Report.generateProgressSeries(stubDB(), { now: progressNow, days: 3 });
        assert.match(threeDays.buckets[23].label, /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun) 21:00$/);
    });

    await checkAsync('generateProgressSeries compares the two halves of the range', async () => {
        const progressNow = Date.UTC(2026, 9, 11); // midnight UTC
        const threeHours = 3 * 60 * 60 * 1000;
        const firstBucket = (progressNow - 3 * DAY) / threeHours;
        const db = stubDB({
            progressRows: [
                { game: 'money-problems', bucket: firstBucket, total: 5, correct_count: 1 },
                { game: 'money-problems', bucket: firstBucket + 23, total: 5, correct_count: 4 },
                { game: 'operations', bucket: firstBucket, total: 4, correct_count: 0 },
                { game: 'operations', bucket: firstBucket + 23, total: 4, correct_count: 4 }
            ]
        });
        const progress = await Report.generateProgressSeries(db, { now: progressNow, days: 3 });
        const money = progress.games.find((game) => game.game === 'money-problems');
        const operations = progress.games.find((game) => game.game === 'operations');
        assert.strictEqual(money.delta, 60);
        assert.strictEqual(operations.delta, null, 'four attempts per half is not enough to compare');
    });

    await checkAsync('generateWeeklySummary calculates metrics and ranks top 3 skills needing practice', async () => {
        const db = stubDB({
            totalsRow: { total: 15, correct_count: 10, wrong_count: 5, active_days: 3, device_count: 1 },
            gamesRows: [
                { game: 'money-calculations', total: 6, correct_count: 3, wrong_count: 3, accuracy_pct: 50.0 },
                { game: 'long-multiplication', total: 4, correct_count: 2, wrong_count: 2, accuracy_pct: 50.0 },
                { game: 'time-calculations', total: 3, correct_count: 2, wrong_count: 1, accuracy_pct: 66.7 },
                { game: 'operations', total: 2, correct_count: 2, wrong_count: 0, accuracy_pct: 100.0 }
            ]
        });

        const summary = await Report.generateWeeklySummary(db, { now: NOW });
        assert.strictEqual(summary.total, 15);
        assert.strictEqual(summary.correct, 10);
        assert.strictEqual(summary.wrong, 5);
        assert.strictEqual(summary.period.days, 7, 'the generator keeps its weekly default');
        // One decimal place; compare via the same integer rounding the reporter uses.
        assert.strictEqual(
            summary.accuracyPct,
            Math.round((summary.correct * 1000) / summary.total) / 10
        );
        assert.strictEqual(summary.activeDays, 3);
        assert.strictEqual(summary.topPractice.length, 3);
        assert.strictEqual(summary.topPractice[0].name, 'Money Calculations');
        assert.strictEqual(summary.topPractice[0].wrong, 3);
        assert.ok(summary.topPractice[0].tip.includes('100 cents'));
        assert.strictEqual(summary.topPractice[1].name, 'Long Multiplication');
        assert.strictEqual(summary.topPractice[2].name, 'Time Calculations');
        assert.strictEqual(summary.mastered.length, 1);
        assert.strictEqual(summary.mastered[0].name, 'Mental Math');
    });

    await checkAsync('generateWeeklySummary handles empty periods cleanly', async () => {
        const db = stubDB();
        const summary = await Report.generateWeeklySummary(db, { now: NOW });
        assert.strictEqual(summary.total, 0);
        assert.strictEqual(summary.accuracyPct, 0);
        assert.strictEqual(summary.topPractice.length, 0);
        assert.strictEqual(summary.mastered.length, 0);
    });

    await checkAsync('active days never exceed the period length', async () => {
        // The window runs from `now - days` up to `now` inclusive, so activity near
        // both ends can touch one more UTC date than the period holds. That mismatch
        // rendered as "8 of 7 days".
        const db = stubDB({
            totalsRow: { total: 10, correct_count: 9, wrong_count: 1, active_days: 8, device_count: 1 }
        });
        const week = await Report.generateWeeklySummary(db, { now: NOW, days: 7 });
        assert.strictEqual(week.activeDays, 7, 'a seven-day window reports at most seven active days');
        const threeDays = await Report.generateWeeklySummary(db, { now: NOW, days: 3 });
        assert.strictEqual(threeDays.activeDays, 3, 'a three-day window reports at most three active days');
    });

    await checkAsync('renderReportHtml and renderReportText contain key metrics, tips and links', () => {
        const mockSummary = {
            period: { sinceFormatted: 'Oct 3, 2026', nowFormatted: 'Oct 10, 2026' },
            total: 10,
            correct: 8,
            wrong: 2,
            accuracyPct: 80,
            activeDays: 2,
            topPractice: [{
                name: 'Money Calculations',
                wrong: 2,
                total: 5,
                accuracyPct: 60,
                skill: 'Column addition of euros and cents',
                tip: 'Remember 100 cents make 1 euro'
            }],
            mastered: [{ name: 'Mental Math', total: 5 }],
            games: [
                { name: 'Money Calculations', total: 5, correct: 3, wrong: 2, accuracyPct: 60 },
                { name: 'Mental Math', total: 5, correct: 5, wrong: 0, accuracyPct: 100 }
            ]
        };

        const html = Report.renderReportHtml(mockSummary);
        assert.ok(html.includes('Brain Wars'), 'html contains title');
        assert.ok(html.includes('Money Calculations'), 'html contains top practice game');
        assert.ok(html.includes('Remember 100 cents make 1 euro'), 'html contains specific tip');
        assert.ok(html.includes('https://alex-just.github.io/brain-wars/'), 'html contains game link');

        const text = Report.renderReportText(mockSummary);
        assert.ok(text.includes('BRAIN WARS - WEEKLY MATH REPORT'));
        assert.ok(text.includes('Money Calculations'));
        assert.ok(text.includes('Remember 100 cents make 1 euro'));
    });

    await checkAsync('the preview shows range tabs and the email keeps its weekly wording', () => {
        const base = {
            total: 0, correct: 0, wrong: 0, accuracyPct: 0, activeDays: 0,
            topPractice: [], mastered: [], games: []
        };
        const nav = [
            { days: 1, href: '/report/preview?days=1', active: false },
            { days: 3, href: '/report/preview?days=3', active: true },
            { days: 7, href: '/report/preview?days=7', active: false },
            { days: 30, href: '/report/preview?days=30', active: false }
        ];
        const previewHtml = Report.renderReportHtml({
            ...base,
            period: { days: 3, sinceFormatted: 'Oct 8, 2026', nowFormatted: 'Oct 10, 2026' }
        }, { nav });

        assert.ok(previewHtml.includes('/report/preview?days=30'), 'preview links to every range');
        assert.ok(previewHtml.includes('aria-current="page"'), 'the active tab is marked');
        assert.ok(previewHtml.includes('past 3 days'), 'the range wording follows the window');
        assert.ok(previewHtml.includes('of 3 days'), 'active days follows the window');
        assert.ok(previewHtml.includes('Math Progress'), 'the preview drops the weekly heading');
        assert.ok(!previewHtml.includes('Weekly Math Progress'), 'no weekly wording beside a range control');

        const emailHtml = Report.renderReportHtml({
            ...base,
            period: { days: 7, sinceFormatted: 'Oct 3, 2026', nowFormatted: 'Oct 10, 2026' }
        });
        assert.ok(emailHtml.includes('Weekly Math Progress'), 'the email keeps its weekly heading');
        assert.ok(emailHtml.includes('past 7 days'), 'the email keeps its seven-day wording');
        assert.ok(!emailHtml.includes('/report/preview?days='), 'the email carries no tabs');
    });

    await checkAsync('the preview renders a progress chart with toggleable games and a trend column', () => {
        const base = {
            total: 90, correct: 45, wrong: 45, accuracyPct: 50, activeDays: 2,
            topPractice: [], mastered: []
        };
        const nav = [
            { days: 1, href: '/report/preview?days=1', active: false },
            { days: 3, href: '/report/preview?days=3', active: true },
            { days: 7, href: '/report/preview?days=7', active: false },
            { days: 30, href: '/report/preview?days=30', active: false }
        ];
        const games = [
            ['unit-conversions', 'Unit Conversions', '#2563eb', 20, 12.5],
            ['money-problems', 'Money Problems', '#db2777', 18, -8],
            ['operations', 'Mental Math', '#4f46e5', 16, 0],
            ['telling-time', 'What Time Is It?', '#ea580c', 14, null],
            ['long-division', 'Long Division', '#0891b2', 12, 3.2],
            ['elapsed-time', 'Elapsed Time', '#d97706', 10, 1.1]
        ].map(([game, name, color, total, delta]) => ({
            game, name, color, total, correct: Math.round(total / 2), accuracyPct: 50, delta,
            points: game === 'telling-time'
                ? [null, { total: 2, correct: 1, accuracyPct: 50 }, null]
                : [{ total: 2, correct: 1, accuracyPct: 50 }, null, { total: 2, correct: 1, accuracyPct: 50 }]
        }));
        const progress = {
            period: { days: 3, since: 0, now: 0 },
            bucketMs: 3 * 60 * 60 * 1000,
            buckets: [
                { start: 0, label: 'Thu 00:00' },
                { start: 3 * 60 * 60 * 1000, label: 'Thu 03:00' },
                { start: 6 * 60 * 60 * 1000, label: 'Thu 06:00' }
            ],
            games
        };
        const summary = {
            ...base,
            period: { days: 3, sinceFormatted: 'Oct 8, 2026', nowFormatted: 'Oct 10, 2026' },
            games: games.map((game) => ({
                game: game.game, name: game.name, total: game.total, correct: game.correct,
                wrong: game.total - game.correct, accuracyPct: game.accuracyPct
            }))
        };

        const html = Report.renderReportHtml(summary, { nav, progress });
        assert.ok(html.includes('Progress by Game'));
        assert.ok(html.includes('data-progress'));
        assert.ok(html.includes('data-game="unit-conversions"'));
        assert.ok(html.includes('data-series="unit-conversions"'));
        assert.ok(html.includes('data-progress-all'));
        assert.ok(html.includes('>Trend</th>'), 'the preview table adds a trend column');
        assert.ok(html.includes('+12.5 pts'));
        assert.ok(html.includes('−8 pts'));
        assert.ok(html.includes('→ 0 pts'));
        assert.match(html, /data-game="unit-conversions"[^>]*checked/, 'multi-point games start visible');
        assert.match(html, /data-game="elapsed-time"[^>]*checked/, 'a two-point game starts visible');
        assert.match(html, /data-game="telling-time"(?![^>]*checked)/, 'a one-point game starts hidden');
        assert.match(html, /class="pw-series is-hidden" data-series="telling-time"/, 'the one-point series starts hidden');
        assert.ok(html.includes('title="Only one point in this range"'), 'single-point games explain why they start off');
        const unitSeries = html.match(/<g class="pw-series[^"]*" data-series="unit-conversions"[^>]*><path[^>]* d="([^"]*)"/);
        assert.ok(unitSeries, 'the unit-conversions series has a path');
        assert.strictEqual((unitSeries[1].match(/M/g) || []).length, 1, 'a gap does not start a new segment');
        assert.strictEqual((unitSeries[1].match(/L/g) || []).length, 1, 'points on either side of a gap are connected');
        assert.ok(html.includes('class="pw-line"'), 'the line is styled for hover');
        assert.ok(html.includes('class="pw-hit"'), 'each line has a wide hover target');
        assert.ok(html.includes('.pw-series.is-dimmed'), 'hover dims the other lines');
        assert.ok(html.includes('.pw-chip.is-dimmed'), 'hover dims the other chips');
        assert.ok(html.includes('pointerenter'), 'hover is wired');
        assert.ok(html.includes("chip.addEventListener('pointerenter'"), 'chip hover focuses its line');
        assert.ok(html.includes('prefers-color-scheme: dark'), 'the preview supports dark mode');
        assert.ok(html.includes('--pw-unit-conversions'), 'game colours switch with the theme');

        const emailHtml = Report.renderReportHtml(summary);
        assert.ok(!emailHtml.includes('Progress by Game'), 'the email stays static');
        assert.ok(!emailHtml.includes('data-progress'), 'the email carries no chart');
        assert.ok(!emailHtml.includes('>Trend</th>'), 'the email keeps its five columns');
        assert.ok(!emailHtml.includes('prefers-color-scheme: dark'), 'the email stays light');
    });

    await checkAsync('the preview trims empty buckets so the lines span the plot', () => {
        const summary = {
            total: 10, correct: 5, wrong: 5, accuracyPct: 50, activeDays: 1,
            topPractice: [], mastered: [],
            period: { days: 7, sinceFormatted: 'Oct 3, 2026', nowFormatted: 'Oct 10, 2026' },
            games: []
        };
        const nav = [{ days: 7, href: '/report/preview?days=7', active: true }];
        const labels = ['Nov 5', 'Nov 6', 'Nov 7', 'Nov 8', 'Nov 9', 'Nov 10', 'Nov 11'];
        const progress = {
            period: { days: 7, since: 0, now: 0 },
            bucketMs: 24 * 60 * 60 * 1000,
            buckets: labels.map((label, index) => ({ start: index * 24 * 60 * 60 * 1000, label })),
            games: [{
                game: 'operations',
                name: 'Mental Math',
                color: '#4f46e5',
                total: 10,
                correct: 5,
                accuracyPct: 50,
                delta: 0,
                points: [
                    null,
                    null,
                    { total: 2, correct: 1, accuracyPct: 50 },
                    null,
                    { total: 2, correct: 1, accuracyPct: 50 },
                    null,
                    null
                ]
            }]
        };
        const html = Report.renderReportHtml(summary, { nav, progress });
        const series = html.match(/<g class="pw-series[^"]*" data-series="operations"[^>]*><path[^>]* d="([^"]*)"/);
        assert.ok(series, 'the operations series has a path');
        // The 760-wide chart has a 44px left margin and an 18px right margin.
        assert.match(series[1], /^M44\.0,/, 'the first data point starts at the left edge of the plot');
        assert.match(series[1], /L742\.0,/, 'the last data point ends at the right edge of the plot');
        assert.ok(html.includes('>Nov 9<'), 'the last data bucket keeps its label');
        assert.ok(!html.includes('>Nov 5<'), 'an empty bucket before the data gets no label');
        assert.ok(!html.includes('>Nov 11<'), 'an empty bucket after the data gets no label');
    });

    await checkAsync('sendReportEmail sends via Resend with Bearer auth and recipient', async () => {
        const originalFetch = globalThis.fetch;
        let sentUrl = null;
        let sentHeaders = null;
        let sentBody = null;

        globalThis.fetch = async (url, options) => {
            sentUrl = url;
            sentHeaders = options.headers;
            sentBody = JSON.parse(options.body);
            return {
                ok: true,
                status: 200,
                text: async () => JSON.stringify({ id: 'resend-123' })
            };
        };

        try {
            const env = { RESEND_API_KEY: 're_test_key_123', REPORT_EMAIL: 'parent@example.com' };
            const summary = {
                period: { sinceFormatted: 'Oct 3, 2026', nowFormatted: 'Oct 10, 2026' },
                total: 5, correct: 4, wrong: 1, accuracyPct: 80, activeDays: 1,
                topPractice: [], mastered: [], games: []
            };
            const result = await Report.sendReportEmail(env, summary);
            assert.strictEqual(result.ok, true);
            assert.strictEqual(result.provider, 'resend');
            assert.strictEqual(sentUrl, 'https://api.resend.com/emails');
            assert.strictEqual(sentHeaders.Authorization, 'Bearer re_test_key_123');
            assert.deepStrictEqual(sentBody.to, ['parent@example.com']);
            assert.ok(sentBody.subject.includes('Brain Wars Weekly'));
        } finally {
            globalThis.fetch = originalFetch;
        }
    });

    await checkAsync('sendReportEmail gracefully reports missing configuration', async () => {
        const summary = {
            period: { sinceFormatted: 'Oct 3, 2026', nowFormatted: 'Oct 10, 2026' },
            total: 0, correct: 0, wrong: 0, accuracyPct: 0, activeDays: 0,
            topPractice: [], mastered: [], games: []
        };
        const noRecipient = await Report.sendReportEmail({}, summary);
        assert.strictEqual(noRecipient.ok, false);
        assert.ok(noRecipient.error.includes('No recipient configured'));

        const noProvider = await Report.sendReportEmail({ REPORT_EMAIL: 'parent@example.com' }, summary);
        assert.strictEqual(noProvider.ok, false);
        assert.strictEqual(noProvider.provider, 'none');
        assert.ok(noProvider.error.includes('No email provider configured'));
    });

    await checkAsync('fetch serves /report/preview as HTML or JSON with token validation', async () => {
        const db = stubDB({
            totalsRow: { total: 5, correct_count: 3, wrong_count: 2, active_days: 1, device_count: 1 },
            gamesRows: [{ game: 'operations', total: 5, correct_count: 3, wrong_count: 2, accuracy_pct: 60 }]
        });
        const env = { DB: db, REPORT_TOKEN: 'secret123' };

        // Missing token -> 401
        const resUnauth = await Worker.default.fetch(stubRequest({ method: 'GET', path: '/report/preview' }), env);
        assert.strictEqual(resUnauth.status, 401);

        // With valid token header -> 200 HTML
        const resHtml = await Worker.default.fetch(stubRequest({
            method: 'GET',
            path: '/report/preview',
            headers: { Authorization: 'Bearer secret123' }
        }), env);
        assert.strictEqual(resHtml.status, 200);
        assert.ok(resHtml.headers.get('Content-Type').includes('text/html'));
        const html = await resHtml.text();
        assert.ok(html.includes('Brain Wars'));
        assert.ok(html.includes('past 3 days'), 'the preview defaults to three days');
        assert.ok(html.includes('past 7 days') === false, 'three days is not the weekly window');
        assert.ok(html.includes('/report/preview?days=30'), 'the preview offers the range tabs');

        // With query param token and format=json -> 200 JSON
        const resJson = await Worker.default.fetch(stubRequest({
            method: 'GET',
            path: '/report/preview?token=secret123&format=json'
        }), env);
        assert.strictEqual(resJson.status, 200);
        const data = await resJson.json();
        assert.strictEqual(data.total, 5);
        assert.strictEqual(data.period.days, 3, 'the preview reports its three-day window');

        // An explicit range wins, and the device filter survives in the tab links
        const resRange = await Worker.default.fetch(stubRequest({
            method: 'GET',
            path: '/report/preview?token=secret123&days=30&device=dev-9'
        }), env);
        const rangeHtml = await resRange.text();
        assert.ok(rangeHtml.includes('past 30 days'), 'an explicit range is honored');
        assert.ok(rangeHtml.includes('token=secret123'), 'tabs keep the token so a click stays authorized');
        assert.ok(rangeHtml.includes('device=dev-9'), 'tabs keep the device filter');
    });

    await checkAsync('the preview serves the progress series in HTML and JSON', async () => {
        const bucketMs = 3 * 60 * 60 * 1000;
        const db = stubDB({
            totalsRow: { total: 5, correct_count: 3, wrong_count: 2, active_days: 1, device_count: 1 },
            gamesRows: [{ game: 'operations', total: 5, correct_count: 3, wrong_count: 2, accuracy_pct: 60 }],
            progressRows: [{
                game: 'operations',
                bucket: Math.floor((Date.now() - 1) / bucketMs),
                total: 5,
                correct_count: 3
            }]
        });
        const env = { DB: db, REPORT_TOKEN: 'secret123' };

        const jsonRes = await Worker.default.fetch(stubRequest({
            method: 'GET',
            path: '/report/preview?token=secret123&days=3&format=json'
        }), env);
        const data = await jsonRes.json();
        assert.strictEqual(data.progress.bucketMs, bucketMs);
        assert.strictEqual(data.progress.games[0].game, 'operations');
        assert.strictEqual(data.progress.games[0].points.length, data.progress.buckets.length);

        const htmlRes = await Worker.default.fetch(stubRequest({
            method: 'GET',
            path: '/report/preview?token=secret123&days=3'
        }), env);
        const html = await htmlRes.text();
        assert.ok(html.includes('Progress by Game'), 'the preview renders the chart');
        assert.ok(html.includes('data-progress'), 'the preview wires the toggles');
        assert.ok(html.includes('data-game="operations"'), 'the chart names the game');
    });

    console.log('report hardening');

    await checkAsync('the preview clamps an oversized days value and bounds its progress series', async () => {
        const db = stubDB({
            totalsRow: { total: 1, correct_count: 1, wrong_count: 0, active_days: 1, device_count: 1 },
            gamesRows: [{ game: 'operations', total: 1, correct_count: 1, wrong_count: 0, accuracy_pct: 100 }]
        });
        const response = await Worker.default.fetch(
            stubRequest({ method: 'GET', path: '/report/preview?days=1000&format=json' }),
            { DB: db }
        );
        assert.strictEqual(response.status, 200);
        const data = await response.json();
        assert.strictEqual(data.period.days, 30, 'an oversized range is clamped to the supported maximum');
        assert.ok(data.progress.buckets.length <= 31, 'the preview does not materialize 1,000 buckets');
        await assert.rejects(
            Report.generateProgressSeries(stubDB(), { now: NOW, days: 1000 }),
            /bucket limit/
        );
    });

    await checkAsync('the report preview is not cacheable', async () => {
        const db = stubDB({
            totalsRow: { total: 1, correct_count: 1, wrong_count: 0, active_days: 1, device_count: 1 },
            gamesRows: [{ game: 'operations', total: 1, correct_count: 1, wrong_count: 0, accuracy_pct: 100 }]
        });
        const env = { DB: db, REPORT_TOKEN: 'secret' };
        const html = await Worker.default.fetch(stubRequest({
            method: 'GET',
            path: '/report/preview',
            headers: { Authorization: 'Bearer secret' }
        }), env);
        assert.strictEqual(html.status, 200);
        assert.strictEqual(html.headers.get('Cache-Control'), 'no-store');

        const jsonRes = await Worker.default.fetch(stubRequest({
            method: 'GET',
            path: '/report/preview?token=secret&format=json'
        }), env);
        assert.strictEqual(jsonRes.status, 200);
        assert.strictEqual(jsonRes.headers.get('Cache-Control'), 'no-store');
    });

    await checkAsync('POST /report/send fails closed without a configured token', async () => {
        const originalFetch = globalThis.fetch;
        let providerCalls = 0;
        globalThis.fetch = async () => {
            providerCalls++;
            return { ok: true, status: 200, text: async () => JSON.stringify({ id: 'sent' }) };
        };

        try {
            const response = await Worker.default.fetch(
                stubRequest({ path: '/report/send', origin: 'https://evil.example' }),
                { DB: stubDB(), REPORT_EMAIL: 'parent@example.com', RESEND_API_KEY: 'test' }
            );
            assert.strictEqual(response.status, 403);
            assert.deepStrictEqual(await response.json(), { error: 'send_disabled' });
            assert.strictEqual(providerCalls, 0, 'the disabled send route must not call the provider');
        } finally {
            globalThis.fetch = originalFetch;
        }
    });

    await checkAsync('POST /report/send requires the configured token and is not cacheable', async () => {
        const originalFetch = globalThis.fetch;
        let providerCalls = 0;
        globalThis.fetch = async () => {
            providerCalls++;
            return { ok: true, status: 200, text: async () => JSON.stringify({ id: 'sent' }) };
        };

        try {
            const env = {
                DB: stubDB(),
                REPORT_EMAIL: 'parent@example.com',
                RESEND_API_KEY: 'test',
                REPORT_TOKEN: 'secret'
            };
            const denied = await Worker.default.fetch(stubRequest({ path: '/report/send' }), env);
            assert.strictEqual(denied.status, 401);
            assert.strictEqual(providerCalls, 0);

            const ok = await Worker.default.fetch(stubRequest({
                path: '/report/send',
                headers: { Authorization: 'Bearer secret' }
            }), env);
            assert.strictEqual(ok.status, 200);
            assert.strictEqual(ok.headers.get('Cache-Control'), 'no-store');
            assert.strictEqual(providerCalls, 1);
        } finally {
            globalThis.fetch = originalFetch;
        }
    });

    await checkAsync('the report HTML escapes a crafted game id in progress styles', () => {
        const crafted = 'x"><img src=x onerror=alert(1)>';
        const summary = {
            period: { days: 7, sinceFormatted: 'Oct 26, 2026', nowFormatted: 'Nov 2, 2026' },
            total: 1, correct: 1, wrong: 0, accuracyPct: 100, activeDays: 1,
            topPractice: [], mastered: [],
            games: [{ game: crafted, name: 'Crafted', total: 1, correct: 1, wrong: 0, accuracyPct: 100 }]
        };
        const progress = {
            bucketMs: 24 * 60 * 60 * 1000,
            buckets: [{ start: NOW - 86400000, label: 'Oct 1' }, { start: NOW, label: 'Oct 2' }],
            games: [{
                game: crafted,
                name: 'Crafted',
                color: '#000000',
                total: 1,
                correct: 1,
                points: [{ total: 1, correct: 1, accuracyPct: 100 }, null]
            }]
        };
        const html = Report.renderReportHtml(summary, {
            nav: [{ days: 7, href: '/report/preview?days=7', active: true }],
            progress
        });
        assert.ok(html.includes('&lt;img'), 'the crafted game id is escaped');
        assert.ok(!html.includes('<img'), 'the crafted game id must not create an element');
    });

    console.log('practice read endpoint');

    await checkAsync('generatePracticeStats groups by game for one device', async () => {
        const stats = await Report.generatePracticeStats(
            stubDB({ gamesRows: [{ game: 'money-problems', total: 28, correct_count: 8, wrong_count: 20, accuracy_pct: 28.6 }] }),
            { days: 3, device: 'd-1', now: NOW }
        );
        assert.strictEqual(stats.period.days, 3);
        assert.strictEqual(stats.period.now, NOW);
        assert.deepStrictEqual(stats.games, [
            { game: 'money-problems', total: 28, correct: 8, wrong: 20, accuracyPct: 28.6 }
        ]);
    });

    await checkAsync('generatePracticeStats without a device returns no rows', async () => {
        const db = stubDB();
        const stats = await Report.generatePracticeStats(db, { days: 3, device: null, now: NOW });
        assert.deepStrictEqual(stats.games, []);
        assert.strictEqual(db.log.inserts.length, 0);
    });

    await checkAsync('GET /practice returns per-game aggregates without a token', async () => {
        const db = stubDB({ gamesRows: [{ game: 'money-problems', total: 28, correct_count: 8, wrong_count: 20, accuracy_pct: 28.6 }] });
        const response = await Worker.default.fetch(
            stubRequest({ method: 'GET', path: '/practice?device=d-1&days=3', origin: 'https://alex-just.github.io' }),
            { DB: db, REPORT_TOKEN: 'secret' }
        );
        assert.strictEqual(response.status, 200);
        assert.strictEqual(response.headers.get('Cache-Control'), 'no-store');
        assert.strictEqual(response.headers.get('Access-Control-Allow-Origin'), 'https://alex-just.github.io');
        const body = await response.json();
        assert.deepStrictEqual(body.games, [
            { game: 'money-problems', total: 28, correct: 8, wrong: 20, accuracyPct: 28.6 }
        ]);
    });

    await checkAsync('GET /practice rejects a bad device and clamps days', async () => {
        const missing = await Worker.default.fetch(stubRequest({ method: 'GET', path: '/practice' }), { DB: stubDB() });
        assert.strictEqual(missing.status, 400);
        const long = await Worker.default.fetch(
            stubRequest({ method: 'GET', path: `/practice?device=${'x'.repeat(65)}` }),
            { DB: stubDB() }
        );
        assert.strictEqual(long.status, 400);
        const clamped = await Worker.default.fetch(
            stubRequest({ method: 'GET', path: '/practice?device=d-1&days=90' }),
            { DB: stubDB() }
        );
        assert.strictEqual(clamped.status, 200);
        assert.strictEqual((await clamped.json()).period.days, 30);
    });

    await checkAsync('scheduled triggers weekly report on Sunday cron', async () => {
        const originalFetch = globalThis.fetch;
        let emailSent = false;
        globalThis.fetch = async () => {
            emailSent = true;
            return { ok: true, status: 200, text: async () => JSON.stringify({ id: 'sent' }) };
        };

        try {
            const db = stubDB({ changes: 1 });
            const env = { DB: db, RESEND_API_KEY: 'test', REPORT_EMAIL: 'parent@example.com' };
            await Worker.default.scheduled({ cron: '0 18 * * SUN' }, env, {});
            assert.strictEqual(emailSent, true, 'weekly email sent on Sunday cron');
            assert.strictEqual(db.log.updates.length, 1, 'IP cleanup also ran');
        } finally {
            globalThis.fetch = originalFetch;
        }
    });

    console.log('challenge practice history');

    const Challenge = require('./challenge.js');
    const PRACTICE_PAYLOAD = { games: [{ game: 'money-problems', total: 28, wrong: 20 }] };

    await checkAsync('loadPracticeHistory parses a successful response', async () => {
        let calledUrl = '';
        const history = await Challenge.loadPracticeHistory({
            fetch: async (url) => { calledUrl = url; return { ok: true, json: async () => PRACTICE_PAYLOAD }; },
            device: 'dev-1',
            endpoint: 'https://worker.example/ingest'
        });
        assert.strictEqual(calledUrl, 'https://worker.example/practice?days=3&device=dev-1');
        assert.deepStrictEqual(history, { 'money-problems': { total: 28, wrong: 20 } });
    });

    await checkAsync('loadPracticeHistory returns null for every failure', async () => {
        const failures = [
            async () => ({ ok: false, status: 500, json: async () => ({}) }),
            async () => { throw new Error('offline'); },
            async () => ({ ok: true, json: async () => { throw new Error('bad json'); } })
        ];
        for (const fetchFn of failures) {
            const history = await Challenge.loadPracticeHistory({
                fetch: fetchFn, device: 'dev-1', endpoint: 'https://worker.example/ingest'
            });
            assert.strictEqual(history, null);
        }
        assert.strictEqual(await Challenge.loadPracticeHistory({ fetch: async () => ({ ok: true }), device: null }), null);
        assert.strictEqual(await Challenge.loadPracticeHistory({ fetch: async () => ({ ok: true }), device: 'dev-1', endpoint: '' }), null);
    });

    await checkAsync('loadPracticeHistory gives up after its timeout', async () => {
        const hangingFetch = (_url, options) => new Promise((_resolve, reject) => {
            options.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        });
        const history = await Challenge.loadPracticeHistory({
            fetch: hangingFetch, device: 'dev-1', endpoint: 'https://worker.example/ingest', timeoutMs: 10
        });
        assert.strictEqual(history, null);
    });

    console.log('\nAll ' + passed + ' checks passed.');
}

runAsyncTests().catch((error) => {
    console.error(error);
    process.exit(1);
});
