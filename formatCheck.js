// ────────────────────────────────────────────────────────────────────────────
//  Format check
//
//  A game ships the same art in several packs and the browser decides which one
//  it gets: AVIF where the browser decodes AVIF, WebP where it does not (iOS ≤ 15,
//  old Android WebViews), the plain PNG pack (720) where it decodes neither
//  (Safari ≤ 13), and the `_low` twin of AVIF / WebP when GR launches it with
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
    watchPlatformErrors, waitForGameReady, buildFinalUrl, forceFormatInit, checkCancel, getClientId,
} = require('./runner');

// block — image formats the browser pretends it cannot decode, so the game falls back:
//   AVIF → WebP → plain PNG (the 720 pack). PNG has no _low twin, so LOW on it loads 720 too.
// expect — the image pack a healthy game loads in this mode (720_avif, 720, 720_webp_low, …)
const MODES = [
    { id: 'avif', label: 'AVIF', block: [], low: false, expect: /^\d+_avif$/, expectLabel: '…_avif' },
    { id: 'webp', label: 'WebP', block: ['avif'], low: false, expect: /^\d+_webp$/, expectLabel: '…_webp' },
    { id: 'png', label: 'PNG', block: ['avif', 'webp'], low: false, expect: /^\d+$/, expectLabel: '720 (PNG)' },
    { id: 'low', label: 'LOW', block: [], low: true, expect: /^\d+_avif_low$/, expectLabel: '…_avif_low' },
    { id: 'webp_low', label: 'WebP LOW', block: ['avif'], low: true, expect: /^\d+_webp_low$/, expectLabel: '…_webp_low' },
];

// why a game that started fine may still not be on the pack a mode is about
function whyOtherPack(mode, loaded, blocked) {
    const got = loaded.join(', ') || 'no image pack';
    const reasons = [];
    const png = mode.block.includes('webp');
    if (png && !loaded.some(p => /^\d+$/.test(p))) {
        reasons.push(blocked.webp
            ? `the WebP probe was blocked ${blocked.webp}× but the game still picked ${got} — or it ships no PNG pack`
            : 'the game picked WebP/AVIF without a probe the tool can block, or it ships no PNG pack');
    } else if (mode.block.includes('avif') && !loaded.some(p => /_webp/.test(p))) {
        reasons.push(blocked.avif
            ? `the AVIF probe was blocked ${blocked.avif}× but the game still picked AVIF`
            : 'the game picked AVIF without a probe the tool can block');
    }
    if (mode.low && !loaded.some(p => /_low$/.test(p))) {
        reasons.push('the LOW flag did not reach the game, or it has no low packs');
    }
    if (!mode.block.length && !mode.low && !loaded.some(p => /_avif/.test(p))) {
        reasons.push('the game has no AVIF pack, or this browser does not decode AVIF');
    }
    return `expected ${mode.expectLabel}, loaded ${got}${reasons.length ? ' — ' + reasons.join('; ') : ''}`;
}

// image packs only — sound (m4a, webm…) and fonts live in the same folder
const IMAGE_PACK_RE = /^\d+(_(webp|avif))?(_low)?$/;

// GR's critical-error popup; when it is up the game is dead whatever else happened
const CRIT_RE = /Something went wrong/i;

const VIEWPORT = { width: 600, height: 1000 };
// After the start screen is ready the game keeps loading in the background: the lazy packs
// (bonus, freespins…) and then the sounds. A broken file there only shows up while that runs,
// so the check waits for the game's own loaders to finish, up to BACKGROUND_TIMEOUT_MS.
const BACKGROUND_TIMEOUT_MS = 60000;
// a game whose loaders cannot be read gets this long to fail on a lazy pack instead
const AFTER_READY_MS = 6000;
// game files only — the runner's own UI also lives under …/assets/
const GAME_ASSET_RE = /\/assets\/(packs|i18n)\//;
// A screenshot this uniform is a blank screen: the game started but nothing was drawn.
// 0.9, not higher: a black screen with only the "tap to start" hand on it is ~95% one colour.
const BLANK_SHARE = 0.9;
// "Ready" is not "drawn": the start screen can still be fading in, or textures still uploading.
// Before judging the screen, wait until two shots in a row look alike and it is not blank —
// up to SETTLE_MAX_MS. A screen still blank after that is a real problem, not a slow frame.
const SETTLE_MAX_MS = 10000;
const SETTLE_STEP_MS = 700;
// mean per-pixel difference (0–255, 32×32 greyscale) below which two shots "look alike";
// the pulsing hand and idle animations stay well under it
const SETTLE_DIFF = 6;
const SHOTS_DIR = path.join(__dirname, 'screenshots', 'format-check');

// Chrome's close() can hang for good (runner.js races it the same way). A hung close
// here kept the whole run stuck at 100% and the screenshots after it never started.
function closeQuietly(target, ms = 3000) {
    return Promise.race([
        Promise.resolve().then(() => target.close()).catch(() => {}),
        new Promise(res => setTimeout(res, ms)),
    ]);
}

// Background loading state from the game's AssetsLoader (slotscore 7 and 8 alike):
// null when it cannot be read, else whether the lazy packs and the sounds are done.
async function backgroundState(page) {
    return page.evaluate(() => {
        const loaders = window.app && window.app.assetsLoader && window.app.assetsLoader._loaders;
        if (!loaders) return null;
        const done = l => !!(l && (l._complete === true || l.complete === true));
        return { lazy: done(loaders.lazy), sound: done(loaders.sound) };
    }).catch(() => null);
}

// Screenshot analysis in a blank page (the game page's CSP may refuse data: images):
// share of the most common colour (64×64, 16 levels per channel) and a 32×32 greyscale
// signature to compare two shots.
async function makeAnalyzer(context) {
    const tmp = await context.newPage();
    return {
        async analyze(png) {
            try {
                return await tmp.evaluate(async b64 => {
                    const img = new Image();
                    img.src = `data:image/png;base64,${b64}`;
                    await img.decode();
                    const c = document.createElement('canvas');
                    const g = c.getContext('2d');
                    c.width = 64;
                    c.height = 64;
                    g.drawImage(img, 0, 0, 64, 64);
                    const d = g.getImageData(0, 0, 64, 64).data;
                    const counts = new Map();
                    for (let i = 0; i < d.length; i += 4) {
                        const key = ((d[i] >> 4) << 8) | ((d[i + 1] >> 4) << 4) | (d[i + 2] >> 4);
                        counts.set(key, (counts.get(key) || 0) + 1);
                    }
                    c.width = 32;
                    c.height = 32;
                    g.drawImage(img, 0, 0, 32, 32);
                    const s = g.getImageData(0, 0, 32, 32).data;
                    const sig = [];
                    for (let i = 0; i < s.length; i += 4) sig.push(Math.round(0.3 * s[i] + 0.59 * s[i + 1] + 0.11 * s[i + 2]));
                    return { share: Math.max(...counts.values()) / (64 * 64), sig };
                }, png.toString('base64'));
            } catch (e) {
                return null;
            }
        },
        close: () => closeQuietly(tmp),
    };
}

const sigDiff = (a, b) => a.reduce((sum, v, i) => sum + Math.abs(v - b[i]), 0) / a.length;

// Waits until the screen is drawn and steady (see SETTLE_*), returns the last shot.
async function settledShot(page, analyzer, status, onWait) {
    const start = Date.now();
    let png = await page.screenshot();
    let info = await analyzer.analyze(png);
    const drawn = i => i && i.share < BLANK_SHARE;
    while (Date.now() - start < SETTLE_MAX_MS) {
        checkCancel(status);
        onWait(Math.round((Date.now() - start) / 1000));
        await page.waitForTimeout(SETTLE_STEP_MS);
        const nextPng = await page.screenshot();
        const next = await analyzer.analyze(nextPng);
        // done when drawn and either steady, or drawn twice in a row (a start screen that
        // never stops animating would otherwise always use the whole wait)
        const steady = info && next && sigDiff(info.sig, next.sig) < SETTLE_DIFF;
        const settled = drawn(next) && (steady || drawn(info));
        png = nextPng;
        info = next;
        if (settled) break;
    }
    return { png, info, waitedMs: Date.now() - start };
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
        backgroundMs: null, missing: [], warnings: null,
    };

    const context = await browser.newContext({
        viewport: VIEWPORT, extraHTTPHeaders: accessHeaders(), ...sessionOption(),
    });
    if (mode.block.length) await context.addInitScript(forceFormatInit, { webp: mode.block.includes('webp') });
    const page = await context.newPage();
    const seen = watchPlatformErrors(page);

    // The game's loader retries a missing file every 2 s forever and never reports it, so a
    // 404 in a pack is a game that hangs on loading (or on the bonus) without a word. Fail on it.
    page.on('response', res => {
        const status = res.status();
        const url = res.url();
        if (status < 400 || !GAME_ASSET_RE.test(url)) return;
        const file = url.split('?')[0].replace(/^.*?\/assets\//, 'assets/');
        if (!result.missing.some(m => m.file === file)) result.missing.push({ file, status });
        if (!seen.assetError) seen.assetError = `game file missing — HTTP ${status} ${file}`;
    });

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

        // keep listening until the game has loaded everything in the background
        const bgStart = Date.now();
        let state = await backgroundState(page);
        if (state === null) {
            const until = Date.now() + AFTER_READY_MS;
            while (Date.now() < until && !seen.assetError) {
                checkCancel(status);
                await page.waitForTimeout(500);
            }
            result.notes.push(`could not read the game's loaders — waited ${AFTER_READY_MS / 1000}s for the background packs instead`);
        } else {
            while (!(state && state.lazy && state.sound) && !seen.assetError
                   && Date.now() - bgStart < BACKGROUND_TIMEOUT_MS) {
                checkCancel(status);
                status.workers[workerId] = `${game} · ${mode.label} · loading packs ${Math.round((Date.now() - bgStart) / 1000)}s`;
                status.current = Object.values(status.workers).join(' | ');
                await page.waitForTimeout(500);
                state = await backgroundState(page) || state;
            }
            if (state && state.lazy && state.sound) {
                result.backgroundMs = Date.now() - bgStart;
            } else if (!seen.assetError) {
                result.warnings = [`background loading did not finish in ${BACKGROUND_TIMEOUT_MS / 1000}s`
                    + ` (packs ${state && state.lazy ? 'done' : 'still loading'}, sounds ${state && state.sound ? 'done' : 'still loading'})`
                    + ' — the rest was not checked'];
            }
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

        // judge (and keep) the screen only once it has finished drawing
        const analyzer = await makeAnalyzer(context);
        let shot;
        try {
            shot = await settledShot(page, analyzer, status, secs => {
                status.workers[workerId] = `${game} · ${mode.label} · waiting for the screen ${secs}s`;
                status.current = Object.values(status.workers).join(' | ');
            });
        } finally {
            await analyzer.close();
        }

        fs.mkdirSync(SHOTS_DIR, { recursive: true });
        const name = `${game}_${mode.id}.png`.replace(/[^\w.-]+/g, '_');
        fs.writeFileSync(path.join(SHOTS_DIR, name), shot.png);
        result.screenshot = `format-check/${name}`;

        if (!result.errors.length) {
            const warnings = result.warnings || [];

            if (!result.imagePacks.some(p => mode.expect.test(p))) {
                // started fine, just not on the pack this mode is about — e.g. a game
                // built without low packs, or a platform that does not pass the LOW flag
                const blocked = await page
                    .evaluate(() => ({ avif: window.__qaAvifBlocked || 0, webp: window.__qaWebpBlocked || 0 }))
                    .catch(() => ({ avif: 0, webp: 0 }));
                warnings.push(whyOtherPack(mode, result.imagePacks, blocked));
            }

            const share = shot.info && shot.info.share;
            if (share != null && share >= BLANK_SHARE) {
                warnings.push(`the screen stayed ${Math.round(share * 100)}% one colour ${Math.round(SETTLE_MAX_MS / 1000)}s after loading — the game did not draw its textures`);
            }

            result.notes.push(...warnings);
            result.verdict = warnings.length ? 'WARN' : 'OK';
        }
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
