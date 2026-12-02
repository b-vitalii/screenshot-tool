const { EventEmitter } = require('events');
const express = require('express');
const { runJob } = require('./runner');
const { runFormatCheck } = require('./formatCheck');
const { analyze } = require('./textAudit');
const { fetchGamesList, getCachedGames, fetchGameLanguages, getCachedLanguages, buildGameUrl, CANDIDATES } = require('./gamesList');
const cfSession = require('./cfSession');
const { hasToken } = require('./cfAccess');

const app = express();
const path = require('path');
const fs = require('fs');
const archiver = require('archiver');
const browsers = [];

// server.js is required from main.js, i.e. it lives in the very same process as
// Electron's `app`. So the "run finished" signal needs no IPC and no preload —
// main.js just listens here and puts a badge on the dock.
const events = new EventEmitter();

// ── run log ─────────────────────────────────────────────────────────────────
// Console output goes to the Electron main process, where nobody can read it.
// Mirror it into a file beside the app so a failed run can be inspected after
// the fact — without it, a failure is only ever a language name in the UI.
const LOG_FILE = path.join(__dirname, 'last-run.log');

function appendLog(level, args) {
    try {
        const line = args
            .map(a => (typeof a === 'string' ? a : require('util').inspect(a, { depth: 3 })))
            .join(' ');
        fs.appendFileSync(LOG_FILE, `[${new Date().toISOString()}] ${level} ${line}\n`);
    } catch (e) { /* logging must never break a run */ }
}

['log', 'warn', 'error'].forEach(level => {
    const original = console[level].bind(console);
    console[level] = (...args) => { original(...args); appendLog(level.toUpperCase(), args); };
});

app.use(express.json());

let status = {
    running: false,
    message: 'Ready',
    cancel: false,

    progress: 0,
    total: 0,
    // stage: '',

    workers: {},
    presets: [],
    failed: [],
    issues: 0,
    broken: 0,
    suspect: 0,
    finished: false
};

// last text-audit report, kept in memory and mirrored to reports/latest.json
let report = null;
const REPORT_DIR = path.join(__dirname, 'reports');
const REPORT_FILE = path.join(REPORT_DIR, 'latest.json');

function saveReport(data) {
    report = data;
    try {
        fs.mkdirSync(REPORT_DIR, { recursive: true });
        fs.writeFileSync(REPORT_FILE, JSON.stringify(data));
    } catch (e) {
        console.error('report write failed', e);
    }
}

const EMPTY_REPORT = {
    total: 0, broken: 0, suspect: 0, rawIssues: 0, shots: 0,
    languages: [], byType: {}, byLang: {}, findings: []
};

function loadReport() {
    try {
        if (fs.existsSync(REPORT_FILE)) report = JSON.parse(fs.readFileSync(REPORT_FILE, 'utf8'));
    } catch (e) { report = null; }
}

// UI
app.get('/', (req, res) => {
    res.sendFile(__dirname + '/index.html');
});

//version
app.get('/version', (req, res) => {
    const pkg = require('./package.json');
    res.json({ version: pkg.version });
});

// ── games list ──────────────────────────────────────────────────────────────
//
// The catalogue is not ours: it lives on GR.Options.available_games inside any
// running game. /games hands over the copy we last stored (instant, no browser),
// /games/refresh opens a game to fetch a fresh one. See gamesList.js.

let gamesRefreshing = false;

// The UI used to build this URL itself, with its own copy of the query string.
// The two copies drifted: gamesList got the full launch-parameter block and the
// UI kept sending the short one, so picking a game from the list opened a
// different URL than pasting one. One builder now, server-side.
app.get('/game-url', (req, res) => {
    const game = String(req.query.game || '').trim();
    if (!game) return res.status(400).json({ ok: false, message: 'No game given' });
    res.json({ ok: true, game, url: buildGameUrl(game, String(req.query.email || '').trim()) });
});

app.get('/games', (req, res) => {
    const games = getCachedGames();
    res.json({ games: games || [] });
});

// ── platform session ────────────────────────────────────────────────────────

let signingIn = false;

app.get('/session', (req, res) => {
    // a service token makes the whole sign-in dance unnecessary
    if (hasToken()) {
        return res.json({ mode: 'token', signedIn: true, needsLogin: false });
    }
    const s = cfSession.status();
    res.json({ mode: 'session', needsLogin: !s.signedIn, signingIn, ...s });
});

app.post('/session/login', async (req, res) => {
    if (hasToken()) {
        return res.json({ ok: true, mode: 'token', message: 'A service token is configured — no sign-in needed' });
    }
    if (signingIn) {
        return res.status(409).json({ ok: false, message: 'A sign-in window is already open' });
    }

    signingIn = true;

    try {
        const game = (req.body && req.body.game) || CANDIDATES[0];
        const email = (req.body && req.body.email) || '';
        const result = await cfSession.signIn(buildGameUrl(game, email), m => console.log('sign-in:', m));
        res.json({ ok: true, mode: 'session', ...result });
    } catch (e) {
        console.error('sign-in failed', e);
        res.status(500).json({ ok: false, message: e.message || 'Sign-in failed' });
    } finally {
        signingIn = false;
    }
});

app.post('/session/logout', (req, res) => {
    res.json({ ok: cfSession.clearSession() });
});

// ── per-game languages ──────────────────────────────────────────────────────
//
let languagesRefreshing = null;   // the game currently being probed, if any

app.get('/languages', (req, res) => {
    const game = String(req.query.game || '');
    res.json({ game, languages: getCachedLanguages(game) });
});

app.post('/languages/refresh', async (req, res) => {
    const game = (req.body && req.body.game) || '';

    if (languagesRefreshing === game) {
        return res.status(409).json({
            ok: false, game,
            languages: getCachedLanguages(game),
            message: `Already checking ${game}`
        });
    }

    languagesRefreshing = game;

    try {
        const email = (req.body && req.body.email) || '';
        res.json(await fetchGameLanguages(game, email));
    } catch (e) {
        console.error('languages refresh failed', e);
        res.status(500).json({
            ok: false, game,
            languages: getCachedLanguages(game),
            message: e.message || 'Languages refresh failed'
        });
    } finally {
        languagesRefreshing = null;
    }
});

app.post('/games/refresh', async (req, res) => {
    if (gamesRefreshing) {
        return res.status(409).json({
            ok: false,
            games: getCachedGames(),
            message: 'Games list is already being updated'
        });
    }

    gamesRefreshing = true;

    try {
        const email = (req.body && req.body.email) || '';
        const result = await fetchGamesList(email);
        res.json(result);
    } catch (e) {
        console.error('games refresh failed', e);
        res.status(500).json({
            ok: false,
            games: getCachedGames(),
            message: e.message || 'Games refresh failed'
        });
    } finally {
        gamesRefreshing = false;
    }
});

// статус

const formatStatus = {
    running: false, finished: false, cancel: false,
    current: '', done: 0, total: 0, results: [], summary: null, message: '',
};


app.get('/status', (req, res) => {

    console.log({
        running: status.running,
        finished: status.finished,
        progress: status.progress,
        total: status.total,
        message: status.message
    });

    const stage = Object.values(status.workers)
        .map(w => `${w.lang}${w.mode ? ' - ' + w.mode : ''}`)
        .join(' | ');

    // during the format phase the main progress bar follows the format check
    const fc = formatStatus.running ? {
        message: '⏳ Checking formats...',
        stage: formatStatus.current,
        total: formatStatus.total,
        progress: formatStatus.total ? Math.round(formatStatus.done / formatStatus.total * 100) : 0,
    } : {};

    res.json({
        ...status,
        stage,
        formatSummary: formatStatus.summary,
        ...fc
    });
});

// games for the format check: everything ticked, plus the pasted URL when no game is selected
function formatCheckGames(body) {
    const email = String(body.email || '').trim();
    const games = [];
    for (const raw of body.fcGames || []) {
        const name = String(raw || '').trim();
        if (name && !games.some(g => g.name === name)) games.push({ name, url: buildGameUrl(name, email) });
    }
    if (!games.length && body.url) {
        let name = 'game';
        try { name = new URL(body.url).searchParams.get('game') || name; } catch (e) {}
        games.push({ name, url: String(body.url) });
    }
    return games;
}

async function runFormatPhase(games, body) {
    Object.assign(formatStatus, {
        running: true, finished: false, cancel: false,
        current: '', done: 0, total: 0, results: [], summary: null, message: '',
    });
    try {
        await runFormatCheck({ games, headless: body.headless !== false, workers: body.workers }, formatStatus, browsers);
        const count = v => formatStatus.results.filter(r => r.verdict === v).length;
        const ok = count('OK'), warn = count('WARN'), fail = count('FAIL');
        formatStatus.summary = { ok, warn, fail, total: formatStatus.results.length };
        formatStatus.message = `${fail ? '❌' : warn ? '⚠️' : '✅'} Formats: ${ok} OK · ${warn} WARN · ${fail} FAIL`;
    } finally {
        formatStatus.running = false;
        formatStatus.finished = true;
        formatStatus.current = '';
    }
}

// запуск
app.post('/run', async (req, res) => {
    if (status.running) {
        return res.status(400).json({
            ok: false,
            message: 'A run is already in progress'
        });
    }

    const body = req.body || {};
    const doShots = body.screenshots !== false;
    const doFormats = body.formatCheck === true;
    if (!doShots && !doFormats) {
        return res.status(400).json({ ok: false, message: 'Turn on screenshots, format check or both' });
    }
    const formatGames = doFormats ? formatCheckGames(body) : [];
    if (doFormats && !formatGames.length) {
        return res.status(400).json({ ok: false, message: 'No game to check — pick one or add games' });
    }

    // const dir = path.join(__dirname, 'screenshots');
    // if (fs.existsSync(dir)) {
    //     fs.rmSync(dir, { recursive: true, force: true });
    // }
    // fs.mkdirSync(dir, { recursive: true });

    status.running = true;
    status.cancel = false;
    status.progress = 0;
    status.total = 0;
    status.workers = {};
    status.presets = [];
    status.failed = [];
    status.failedDetail = [];
    try { fs.writeFileSync(LOG_FILE, ''); } catch (e) {}
    status.issues = 0;
    status.broken = 0;
    status.suspect = 0;
    status.finished = false;
    status.message = doShots ? '⏳ Running screenshots...' : '⏳ Checking formats...';
    status.formatOnly = !doShots;
    report = null;

    res.json({ ok: true, formatGames: formatGames.map(g => g.name) });

    try {
        if (doFormats) {
            await runFormatPhase(formatGames, body);
            if (!doShots) {
                status.progress = 100;
                status.running = false;
                status.finished = true;
                status.message = formatStatus.message;
                events.emit('run-finished', { ok: true, findings: 0, cancelled: false });
                return;
            }
            status.message = '⏳ Running screenshots...';
            status.progress = 0;
            status.total = 0;
        }

        const result = await runJob(req.body, status, browsers);

        // text audit — never let a bad analysis fail a good screenshot run
        if (req.body.textChecks === false) {
            saveReport({ ...EMPTY_REPORT, generatedAt: new Date().toISOString(), skipped: true });
        } else {
            try {
                const shots = (result && result.shots) || [];
                const data = analyze(shots, {
                    suspects: req.body.suspects !== false,
                    overlap: req.body.overlapCheck === true
                });
                data.generatedAt = new Date().toISOString();
                data.game = req.body.gameName || null;
                saveReport(data);
                status.issues = data.total;
                status.broken = data.broken;
                status.suspect = data.suspect;
                console.log(`text audit: ${data.total} finding(s) from ${data.rawIssues} raw hit(s) — ${data.broken} broken, ${data.suspect} suspect, over ${data.shots} shot(s), ${data.texts} visible text(s)`);
                console.log(`  filtered out: ${data.skipped.hidden} hidden (other paytable pages), ${data.skipped.offscreen} fully off-screen`);
            } catch (e) {
                console.error('text audit failed', e);
            }
        }

        status.progress = 100;
        status.running = false;
        status.finished = true;

        const failed = (result && result.failures) || [];
        status.failed = failed.map(f => f.lang);
        status.failedDetail = failed.map(f => ({ lang: f.lang, message: f.message }));

        const findingsPart = status.issues
            ? `⚠️ ${status.issues} finding${status.issues === 1 ? '' : 's'}`
            : '';
        // the reason matters more than the count: without it the UI only ever
        // said which languages failed, never why
        const failedPart = failed.length
            ? `❌ ${failed.length} lang${failed.length === 1 ? '' : 's'} failed: `
              + `${status.failed.join(', ')} — ${failed[0].message}`
            : '';

        status.message = [
            failed.length ? '⚠️ Done with errors' : '✅ Done',
            findingsPart,
            failedPart,
            doFormats && formatStatus.summary ? formatStatus.message : ''
        ].filter(Boolean).join(' · ');

        events.emit('run-finished', { ok: true, findings: status.issues || 0, cancelled: false });

    } catch (e) {
        status.finished = true;
        status.running = false;
        status.stage = '';

        if (e.message === 'CANCELLED') {
            status.message = '🛑 Cancelled';
        } else {
            status.message = `❌ ${e.message}`;
        }

        events.emit('run-finished', {
            ok: false,
            findings: status.issues || 0,
            cancelled: e.message === 'CANCELLED'
        });
    } finally {
        browsers.length = 0;
        console.log('🧨 FINALLY BLOCK ENTERED');
        status.cancel = false;
        status.workers = {};
        console.log('🧾 FINAL STATUS:', JSON.stringify(status, null, 2));
    }
});

app.post('/cancel', async (req, res) => {

    if (!status.running) {
        return res.json({ ok: false, message: 'No running job' });
    }

    status.cancel = true;
    formatStatus.cancel = true;
    status.running = false;
    status.finished = true;

    status.message = '🛑 Cancelling...';

    status.progress = 0;
    status.total = 0;
    status.stage = '';
    status.workers = {};

    const toClose = [...browsers];

    browsers.length = 0;

    await Promise.allSettled(
        toClose.map(b => b.close())
    );

    res.json({ ok: true });
});

// ── format check ────────────────────────────────────────────────────────────
// Opens each game once per asset pack (AVIF, WebP, LOW, WebP LOW) and reports
// whether it started and what failed to load. See formatCheck.js. It runs as
// the first phase of /run (Options → Format check); this is only its state.


app.get('/format-check/status', (req, res) => {
    res.json(formatStatus);
});

// Clear in the UI — forget the last results, so a reload does not bring them back
app.post('/format-check/clear', (req, res) => {
    if (formatStatus.running) return res.status(400).json({ ok: false, message: 'The format check is still running' });
    Object.assign(formatStatus, { finished: false, current: '', done: 0, total: 0, results: [], summary: null, message: '' });
    try { fs.rmSync(path.join(__dirname, 'screenshots', 'format-check'), { recursive: true, force: true }); } catch (e) {}
    res.json({ ok: true });
});

app.get('/issues', (req, res) => {
    if (!report) loadReport();
    res.json(report || EMPTY_REPORT);
});

app.get('/screenshots', (req, res) => {
    const baseDir = path.join(__dirname, 'screenshots');

    function readDir(dir) {
        if (!fs.existsSync(dir)) return [];

        return fs.readdirSync(dir)
            .sort((a, b) =>
                a.localeCompare(b, undefined, {
                    numeric: true,
                    sensitivity: 'base'
                })
            )
            .map(name => {

                const full = path.join(dir, name);
                const stat = fs.statSync(full);

                if (stat.isDirectory()) {
                    return {
                        name,
                        type: 'folder',
                        children: readDir(full)
                    };
                }

                return {
                    name,
                    type: 'file',
                    url: `/file/${path.relative(baseDir, full).replace(/\\/g, '/')}`
                };
            });
    }

    res.json(readDir(baseDir));
});

// app.use('/file', express.static(path.join(__dirname, 'screenshots')));
app.use('/file', express.static(path.join(__dirname, 'screenshots'), {
    etag: false,
    lastModified: false,
    setHeaders: (res) => {
        res.setHeader('Cache-Control', 'no-store');
    }
}));

app.post('/cleanup', (req, res) => {
    const dir = path.join(__dirname, 'screenshots');

    try {
        if (fs.existsSync(dir)) {
            fs.rmSync(dir, {
                recursive: true,
                force: true
            });
        }

        fs.mkdirSync(dir, { recursive: true });

        res.json({ ok: true });

    } catch (e) {
        console.error(e);
        res.status(500).json({ ok: false });
    }
});

app.get('/download-zip', (req, res) => {
    const dir = path.join(__dirname, 'screenshots');

    if (!fs.existsSync(dir)) {
        return res.status(404).send('No screenshots found');
    }

    res.setHeader('Content-Type', 'application/zip');
    // res.setHeader('Content-Disposition', 'attachment; filename=screenshots.zip');
    // const gameName = req.query.name || 'screenshots';
    const gameName = 'screenshots';
    const today = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Disposition', `attachment; filename=${gameName}_${today}.zip`);

    const archive = archiver('zip', {
        zlib: { level: 9 }
    });

    archive.on('error', err => {
        console.error(err);
        res.status(500).send('Zip error');
    });

    archive.pipe(res);

    archive.directory(dir, false);

    archive.finalize();
});

app.listen(3000, () => {
    console.log('UI running on http://localhost:3000');
});

module.exports = { events };

