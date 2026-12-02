// ────────────────────────────────────────────────────────────────────────────
//  Format check
//
//  A game ships the same art in several packs and the browser decides which one
//  it gets: AVIF where the browser decodes AVIF, WebP where it does not (iOS ≤ 15,
//  old Android WebViews), and the `_low` twin of either when GR launches it with
//  game_client_asset_mode=LOW. A broken pack only hurts the players who get it —
//  3_hot_teapots shipped WebP bitmap fonts pointing at ".webp" and nobody with a
//  modern browser could see it. So this opens every game once per pack and says
//  whether it started, which pack it really loaded and what failed to load.
// ────────────────────────────────────────────────────────────────────────────

const { chromium } = require('playwright');
const path = require('path');
const fs = require('fs');
const { accessHeaders, isAccessLogin, accessError } = require('./cfAccess');
const { sessionOption } = require('./cfSession');
const {
    watchPlatformErrors, waitForGameReady, buildFinalUrl, forceWebpInit, checkCancel, getClientId,
} = require('./runner');

// expect — the image pack a healthy game loads in this mode (720_avif, 720_webp_low, …)
const MODES = [
    { id: 'avif', label: 'AVIF', forceWebp: false, low: false, expect: /^\d+_avif$/, expectLabel: '…_avif' },
    { id: 'webp', label: 'WebP', forceWebp: true, low: false, expect: /^\d+_webp$/, expectLabel: '…_webp' },
    { id: 'low', label: 'LOW', forceWebp: false, low: true, expect: /^\d+_avif_low$/, expectLabel: '…_avif_low' },
    { id: 'webp_low', label: 'WebP LOW', forceWebp: true, low: true, expect: /^\d+_webp_low$/, expectLabel: '…_webp_low' },
];

// why a game that started fine may still not be on the pack a mode is about
function whyOtherPack(mode, loaded, avifBlocked) {
    const got = loaded.join(', ') || 'no image pack';
    const reasons = [];
    if (mode.forceWebp && !loaded.some(p => /_webp/.test(p))) {
        reasons.push(avifBlocked
            ? `the AVIF probe was blocked ${avifBlocked}× but the game still picked AVIF`
            : 'the game picked AVIF without a probe the tool can block');
    }
    if (mode.low && !loaded.some(p => /_low$/.test(p))) {
        reasons.push('the LOW flag did not reach the game, or it has no low packs');
    }
    if (!mode.forceWebp && !mode.low && !loaded.some(p => /_avif/.test(p))) {
        reasons.push('the game has no AVIF pack, or this browser does not decode AVIF');
    }
    return `expected ${mode.expectLabel}, loaded ${got}${reasons.length ? ' — ' + reasons.join('; ') : ''}`;
}

// image packs only — sound (m4a, webm…) and fonts live in the same folder
const IMAGE_PACK_RE = /^\d+(_(webp|avif))?(_low)?$/;

// GR's critical-error popup; when it is up the game is dead whatever else happened
const CRIT_RE = /Something went wrong/i;

const VIEWPORT = { width: 600, height: 1000 };
// the bonus bundle and other lazy packs load after the start screen is ready —
// a broken file there shows up only in these seconds
const AFTER_READY_MS = 6000;
const SHOTS_DIR = path.join(__dirname, 'screenshots', 'format-check');

// Chrome's close() can hang for good (runner.js races it the same way). A hung close
// here kept the whole run stuck at 100% and the screenshots after it never started.
function closeQuietly(target, ms = 3000) {
    return Promise.race([
        Promise.resolve().then(() => target.close()).catch(() => {}),
        new Promise(res => setTimeout(res, ms)),
    ]);
}

async function critPopupText(page) {
    for (const frame of page.frames()) {
        const text = await frame
            .evaluate(() => (document.body && document.body.innerText) || '')
            .catch(() => '');
        const m = CRIT_RE.exec(text);
        if (m) return m[0];
    }
    return null;
}

async function checkOne(browser, { game, url, mode, timeoutMs, status, workerId, clientId }) {
    const result = {
        game, mode: mode.id, label: mode.label,
        verdict: 'FAIL', started: false, loadMs: null,
        packs: [], imagePacks: [], expected: mode.expectLabel,
        notes: [], errors: [], screenshot: null,
    };

    const context = await browser.newContext({
        viewport: VIEWPORT, extraHTTPHeaders: accessHeaders(), ...sessionOption(),
    });
    if (mode.forceWebp) await context.addInitScript(forceWebpInit);
    const page = await context.newPage();
    const seen = watchPlatformErrors(page);

    try {
        // tagged per worker like screenshot runs, so parallel checks are separate sessions
        const finalUrl = buildFinalUrl(url, 'en', workerId, true, clientId, mode.low ? 'LOW' : null);
        await page.goto(finalUrl);
        await page.waitForLoadState('domcontentloaded');
        if (isAccessLogin(page.url())) throw new Error(accessError(page.url()));

        result.loadMs = await waitForGameReady(page, seen, timeoutMs, status, secs => {
            status.workers[workerId] = `${game} · ${mode.label} · loading ${secs}s`;
            status.current = Object.values(status.workers).join(' | ');
        });
        result.started = true;

        // keep listening while the lazy packs come in
        const until = Date.now() + AFTER_READY_MS;
        while (Date.now() < until && !seen.assetError) {
            checkCancel(status);
            await page.waitForTimeout(500);
        }
    } catch (e) {
        if (e.message === 'CANCELLED') throw e;
        result.errors.push(e.message);
    }

    try {
        const crit = await critPopupText(page);
        if (crit) result.errors.push(`GR popup: "${crit}"`);
        if (seen.assetError && !result.errors.some(m => m.includes(seen.assetError))) {
            result.errors.push(`asset error: ${seen.assetError}`);
        }

        result.packs = [...seen.packs].sort();
        result.imagePacks = result.packs.filter(p => IMAGE_PACK_RE.test(p));

        // what else the page complained about, for the FAIL case
        if (result.errors.length) {
            for (const line of seen.all) {
                if (result.errors.length >= 6) break;
                const said = line.replace(/^\w+: /, '');
                if (!result.errors.some(m => m.includes(said))) result.errors.push(line);
            }
        }

        if (!result.errors.length) {
            if (result.imagePacks.some(p => mode.expect.test(p))) {
                result.verdict = 'OK';
            } else {
                // started fine, just not on the pack this mode is about — e.g. a game
                // built without low packs, or a platform that does not pass the LOW flag
                result.verdict = 'WARN';
                const avifBlocked = await page.evaluate(() => window.__qaAvifBlocked || 0).catch(() => 0);
                result.notes.push(whyOtherPack(mode, result.imagePacks, avifBlocked));
            }
        }

        fs.mkdirSync(SHOTS_DIR, { recursive: true });
        const name = `${game}_${mode.id}.png`.replace(/[^\w.-]+/g, '_');
        await page.screenshot({ path: path.join(SHOTS_DIR, name) });
        result.screenshot = `format-check/${name}`;
    } catch (e) {
        result.errors.push(`could not inspect the page: ${e.message}`);
        result.verdict = 'FAIL';
    } finally {
        await closeQuietly(context);
    }

    return result;
}

/**
 * @param {{games: {name: string, url: string}[], headless?: boolean, workers?: number, loadTimeoutMs?: number}} config
 * @param {object} status   live state the UI polls: current, done, total, results, cancel
 * @param {object[]} browsers  shared list, so Cancel can close the browsers
 */
async function runFormatCheck(config, status, browsers) {
    const games = config.games || [];
    const timeoutMs = Number.isFinite(config.loadTimeoutMs) ? config.loadTimeoutMs : 90000;
    const clientId = getClientId();

    // one task per game × mode; workers take the next one as they free up
    const tasks = [];
    games.forEach((g, gi) => MODES.forEach((mode, mi) => tasks.push({ ...g, mode, order: gi * MODES.length + mi })));
    const workersCount = Math.max(1, Math.min(Number(config.workers) || 1, 4, tasks.length));

    status.total = tasks.length;
    status.done = 0;
    status.results = [];
    status.workers = {};
    status.current = '';

    fs.rmSync(SHOTS_DIR, { recursive: true, force: true });

    let next = 0;
    const worker = async workerId => {
        const browser = await chromium.launch({
            channel: 'chrome',
            headless: config.headless ?? true,
            args: ['--disable-dev-shm-usage', '--no-sandbox', '--disable-setuid-sandbox'],
        });
        browsers.push(browser);
        try {
            while (next < tasks.length) {
                checkCancel(status);
                const task = tasks[next++];
                status.workers[workerId] = `${task.name} · ${task.mode.label}`;
                status.current = Object.values(status.workers).join(' | ');

                const r = await checkOne(browser, {
                    game: task.name, url: task.url, mode: task.mode, timeoutMs, status, workerId, clientId,
                });
                r.order = task.order;
                status.results.push(r);
                status.results.sort((a, b) => a.order - b.order);
                status.done++;
                console.log(
                    `format check ${task.name} ${task.mode.label}: ${r.verdict}`
                    + ` · packs ${r.imagePacks.join(', ') || '—'}`
                    + (r.errors.length ? ` · ${r.errors[0]}` : '')
                    + (r.notes.length ? ` · ${r.notes[0]}` : '')
                );
            }
        } finally {
            delete status.workers[workerId];
            status.current = Object.values(status.workers).join(' | ');
            await closeQuietly(browser);
        }
    };

    console.log(`format check: ${games.length} game(s) × ${MODES.length} formats, ${workersCount} worker(s)`);
    await Promise.all(Array.from({ length: workersCount }, (_, i) => worker(i)));

    return status.results;
}

module.exports = { runFormatCheck, MODES };
