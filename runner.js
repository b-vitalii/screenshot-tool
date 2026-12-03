const { chromium } = require('playwright');
const path = require('path');
const fs = require('fs');
const { collectTexts } = require('./textAudit');
const { accessHeaders, isAccessLogin, accessError } = require('./cfAccess');
const { sessionOption } = require('./cfSession');

// ────────────────────────────────────────────────────────────────────────────
//  Aspect-ratio presets
//
//  A preset is an aspect ratio + an orientation. The pixel size is derived:
//    landscape → height is fixed (base.landscape), width  = height * w/h
//    portrait  → width  is fixed (base.portrait),  height = width  * h/w
//
//  With the default bases this reproduces the historical hardcoded viewports
//  exactly:  16x9 landscape → 1280x720,  12x20 portrait → 600x1000.
// ────────────────────────────────────────────────────────────────────────────

const CLIENT_ID_FILE = path.join(__dirname, 'client-id.json');

function getClientId() {
    try {
        if (fs.existsSync(CLIENT_ID_FILE)) {
            const saved = JSON.parse(fs.readFileSync(CLIENT_ID_FILE, 'utf8'));
            if (saved && /^[a-z0-9]{4,8}$/.test(saved.clientId)) return saved.clientId;
        }
    } catch (e) {
        console.error('client id read failed:', e.message);
    }

    const id = Math.random().toString(36).slice(2, 6).replace(/[^a-z0-9]/g, '0');

    try {
        fs.writeFileSync(CLIENT_ID_FILE, JSON.stringify({ clientId: id, createdAt: new Date().toISOString() }, null, 2));
        console.log(`client id generated: ${id}`);
    } catch (e) {
        console.error('client id write failed:', e.message);
    }

    return id;
}

const ATTEMPTS_PER_LANG = 2;

const DEFAULT_BASE = {
    landscape: 720,  // fixed height
    portrait:  600   // fixed width
};

const DEFAULT_RATIOS = {
    landscape: ['16x9'],
    portrait:  ['12x20']
};

// Accepts either an aspect ratio ("16:9", "9x20") or an explicit resolution
// ("1280x720"). Both sides >= 100 means the user typed pixels, not a ratio.
function parseSpec(str) {
    const m = String(str).trim().match(/^(\d+(?:\.\d+)?)\s*[x:×]\s*(\d+(?:\.\d+)?)$/i);
    if (!m) return null;

    const w = parseFloat(m[1]);
    const h = parseFloat(m[2]);

    if (!(w > 0) || !(h > 0)) return null;

    return { kind: (w >= 100 && h >= 100) ? 'size' : 'ratio', w, h };
}

function specId(spec) {
    return `${spec.w}x${spec.h}`;
}

function specLabel(spec) {
    return spec.kind === 'size' ? `${spec.w}×${spec.h}` : `${spec.w}:${spec.h}`;
}

function presetSize(orientation, spec, base) {
    if (spec.kind === 'size') {
        return { width: Math.round(spec.w), height: Math.round(spec.h) };
    }

    if (orientation === 'landscape') {
        const height = base.landscape;
        return { width: Math.round(height * (spec.w / spec.h)), height };
    }

    const width = base.portrait;
    return { width, height: Math.round(width * (spec.h / spec.w)) };
}

function buildPresets(config) {
    const base = {
        landscape: Number(config.base?.landscape) || DEFAULT_BASE.landscape,
        portrait:  Number(config.base?.portrait)  || DEFAULT_BASE.portrait
    };

    const orientations = config.mode === 'both'
        ? ['landscape', 'portrait']
        : [config.mode];

    const presets = [];

    for (const orientation of orientations) {
        const raw = config.ratios?.[orientation];
        const list = Array.isArray(raw) && raw.length
            ? raw
            : DEFAULT_RATIOS[orientation];

        const seen = new Set();

        for (const item of list) {
            const spec = parseSpec(item);
            if (!spec) continue;

            const id = specId(spec);
            if (seen.has(id)) continue;
            seen.add(id);

            presets.push({
                id,
                label: specLabel(spec),
                orientation,
                ...presetSize(orientation, spec, base)
            });
        }
    }

    // never leave a run with nothing to do
    if (!presets.length) {
        for (const orientation of orientations) {
            const spec = parseSpec(DEFAULT_RATIOS[orientation][0]);
            presets.push({
                id: specId(spec),
                label: specLabel(spec),
                orientation,
                ...presetSize(orientation, spec, base)
            });
        }
    }

    return presets;
}

// ────────────────────────────────────────────────────────────────────────────
//  Layout settling
//
//  Replaces the old fixed `waitForTimeout(500)` after a resize. We confirm the
//  viewport actually reached the page, let two animation frames run so the
//  game's resize handler has relaid everything out, then wait a short settle.
//  Deterministic and, in practice, faster than the flat 500ms.
// ────────────────────────────────────────────────────────────────────────────

async function waitForLayout(page, preset, settleMs = 250) {
    try {
        await page.waitForFunction(
            ({ w, h }) => window.innerWidth === w && window.innerHeight === h,
            { w: preset.width, h: preset.height },
            { timeout: 5000 }
        );
    } catch (e) {
        // viewport never reported the expected size — keep going, the fixed
        // settle below still gives the game a chance to catch up
    }

    try {
        await page.evaluate(
            () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        );
    } catch (e) { /* page busy — ignore */ }

    if (settleMs > 0) await page.waitForTimeout(settleMs);
}

async function applyPreset(page, preset, settleMs) {
    await page.setViewportSize({ width: preset.width, height: preset.height });
    await waitForLayout(page, preset, settleMs);
}

// ────────────────────────────────────────────────────────────────────────────

async function skipStartScreen(page) {
    await page.evaluate(() => {
        window.TestActions.closeStartScreen();
    });

    await page.waitForFunction(() => {
        return window.TestVars?.isStartScreenClosed === true;
    }, { timeout: 10000 });

    await page.waitForTimeout(1400);

    const canvas = await page.$('canvas');
    const box = await canvas.boundingBox();
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;

    await page.mouse.click(x, y);
    await page.waitForTimeout(150);
    await page.mouse.click(x, y);
}

// There used to be an unconditional page.mouse.click(10, 10) here, before the
// start-screen shots. That point sits exactly on the in-game DevTools button
// (left 6px / top 6px, 24x24), so the click was swallowed by that DOM element
// and never reached the game canvas — it did nothing except open the toolbar,
// which then covered every screenshot. Moving it to clear ground made it land
// on the canvas for the first time, where the game read it as a tap and closed
// the start screen. So the click was never needed: it is gone.
//
// If some game ever does need one interaction first, pass startClickX/startClickY
// in the run config and it will click there. Nothing clicks by default.
// Note for that case: do NOT use y ≈ 36–60, that is the Additional DevTools
// button, directly below the core one.

function filePrefix(gameName) {
    return gameName ? `${gameName}_` : '';
}

const PLATFORM_ERROR_RE = /SERVER_ERROR|INVALID_TOKEN|TOKEN_EXPIRED|SESSION_EXPIRED/i;

// A game whose main bundle failed to load still goes on to InitState and dies on the first
// missing asset — that is exactly what the WebP check is for, so these lines fail the run at once
// instead of waiting out the load timeout behind a "Something went wrong" popup.
const ASSET_ERROR_RE = /does not exist in the loaded resources|could not be loaded as we don't know how to parse it|\[Loader\.load\] Failed to load/i;

// Packs the game actually requested: …/assets/packs/<pack>/file → 720_webp, 720_avif_low, …
const PACK_RE = /\/assets\/packs\/(\d+(?:_[a-z]+)*)\//i;

// Forced image format: runs in every frame before the game's own code and makes the browser look
// like one that cannot decode AVIF — and, with { webp: true }, WebP either — so the game picks its
// WebP pack (iOS ≤ 15) or its plain PNG pack (Safari ≤ 13). Games probe support like this:
//   - AVIF, asset_format_extension (slotscore 7): createImageBitmap(new Blob([avif], {type: 'image/avif'}))
//   - AVIF / WebP, slotscore 8 core: PIXI.detectAvif / detectWebp → new Image() with a data: URL
//     (or fetch(data:…) + createImageBitmap where there is no Image)
//   - WebP, slotscore 7 core: Modernizr's webp test → new Image() with data:image/webp URLs
// Only these probes are refused: real .webp / .avif files load and decode as usual.
// window.__qaAvifBlocked / __qaWebpBlocked count the refusals, so a run can tell
// "the probe was blocked" from "the game never probed".
function forceFormatInit(opts) {
    if (window.__qaForceFormat) return;
    window.__qaForceFormat = true;
    const blockWebp = !!(opts && opts.webp);
    window.__qaAvifBlocked = 0;
    window.__qaWebpBlocked = 0;

    // a header with no image data: any decoder rejects it, so onerror fires as it would
    const BROKEN = { avif: 'data:image/avif;base64,AAAAIGZ0eXBhdmlm', webp: 'data:image/webp;base64,UklGRgAAAABXRUJQ' };
    const probeOf = v => {
        if (typeof v !== 'string') return null;
        const m = /^data:image\/(avif|webp)[;,]/i.exec(v.trim());
        if (!m) return null;
        const kind = m[1].toLowerCase();
        return kind === 'avif' || blockWebp ? kind : null;
    };
    const count = kind => { if (kind === 'avif') window.__qaAvifBlocked++; else window.__qaWebpBlocked++; };

    const bitmap = window.createImageBitmap;
    if (typeof bitmap === 'function') {
        window.createImageBitmap = function(source, ...rest) {
            if (typeof Blob !== 'undefined' && source instanceof Blob && /image\/avif/i.test(source.type)) {
                count('avif');
                return Promise.reject(new DOMException('AVIF disabled by QA tool', 'InvalidStateError'));
            }
            return bitmap.call(this, source, ...rest);
        };
    }

    const desc = window.HTMLImageElement && Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src');
    if (desc && desc.set) {
        Object.defineProperty(HTMLImageElement.prototype, 'src', {
            ...desc,
            set(v) {
                const kind = probeOf(v);
                if (kind) { count(kind); v = BROKEN[kind]; }
                return desc.set.call(this, v);
            },
        });
        const setAttribute = Element.prototype.setAttribute;
        Element.prototype.setAttribute = function(name, value) {
            const kind = this instanceof HTMLImageElement && String(name).toLowerCase() === 'src' && probeOf(value);
            if (kind) { count(kind); value = BROKEN[kind]; }
            return setAttribute.call(this, name, value);
        };
    }

    const fetchFn = window.fetch;
    if (typeof fetchFn === 'function') {
        window.fetch = function(input, ...rest) {
            const kind = probeOf(typeof input === 'string' ? input : (input && input.url));
            if (kind) {
                count(kind);
                return Promise.reject(new TypeError(`${kind.toUpperCase()} disabled by QA tool`));
            }
            return fetchFn.call(this, input, ...rest);
        };
    }
}

// game_client_asset_mode=LOW → the `_low` packs. The dev_ flag is how the playground overrides
// game options; the plain one is what asset_format_extension reads from the runner's URL.
const ASSET_MODE_PARAMS = ['dev_game_client_asset_mode', 'game_client_asset_mode'];

function watchPlatformErrors(page) {
    // `message` is the one error we act on; `all` is everything the page said,
    // kept because the matched line alone never explains WHY a game was refused
    // `assetError` — the game could not load its own assets (broken pack, see ASSET_ERROR_RE);
    // `packs` — which asset packs it requested, so a run can say what it actually tested
    const seen = { message: null, assetError: null, all: [], packs: new Set() };

    const note = (where, text) => {
        const line = String(text || '').split('\n')[0].slice(0, 300);
        if (!line) return;
        if (seen.all.length < 25) seen.all.push(`${where}: ${line}`);
        if (!seen.message && PLATFORM_ERROR_RE.test(line)) seen.message = line;
        if (!seen.assetError && ASSET_ERROR_RE.test(line)) seen.assetError = line;
    };

    page.on('pageerror', err => note('pageerror', (err && err.message) || err));
    page.on('console', msg => {
        const type = msg.type();
        if (type === 'error') note('console', msg.text());
        // PIXI reports a file it cannot parse as a warning, not an error
        else if (type === 'warning' && ASSET_ERROR_RE.test(msg.text())) note('console', msg.text());
    });
    page.on('request', req => {
        const m = PACK_RE.exec(req.url());
        if (m) seen.packs.add(m[1]);
    });
    page.on('requestfailed', req => {
        const f = req.failure();
        note('requestfailed', `${req.url().slice(0, 160)} — ${(f && f.errorText) || 'failed'}`);
    });
    page.on('response', res => {
        if (res.status() >= 400) note('http', `${res.status()} ${res.url().slice(0, 160)}`);
    });

    return seen;
}

// This is the longest wait in a run — up to loadTimeoutMs, twice per language.
// It used to ignore Cancel and report nothing, so a game that never loads looked
// exactly like a frozen app: 0%, no error, nothing moving for minutes.
async function waitForGameReady(page, platformError, timeoutMs, status, onWaiting) {
    const started = Date.now();

    while (Date.now() - started < timeoutMs) {
        checkCancel(status);

        if (platformError.message) {
            throw new Error(`the platform refused the session — ${platformError.message}`);
        }

        if (platformError.assetError) {
            throw new Error(`game assets failed to load — ${platformError.assetError}`);
        }

        const ready = await page
            .evaluate(() => !!(window.TestFuncs && window.TestFuncs.canCloseStartScreen
                && window.TestFuncs.canCloseStartScreen()))
            .catch(() => false);

        if (ready) return Date.now() - started;

        onWaiting?.(Math.round((Date.now() - started) / 1000));

        await page.waitForTimeout(250);
    }

    if (platformError.message) {
        throw new Error(`the platform refused the session — ${platformError.message}`);
    }

    throw new Error(
        `game never became ready in ${Math.round(timeoutMs / 1000)}s `
        + `(canCloseStartScreen stayed false)`
    );
}

async function saveFailureShot(page, lang, gameName) {
    const dir = path.join(__dirname, 'screenshots', '_failures');
    fs.mkdirSync(dir, { recursive: true });
    const name = `${filePrefix(gameName)}${lang}_failed.png`;
    await page.screenshot({ path: path.join(dir, name) });
    console.log(`   ↳ saved screenshots/_failures/${name}`);
}

async function runForLang(context, opts) {
    const page = await context.newPage();

    try {
        await runLangOnPage(page, opts);
    } catch (e) {
        if (e.message !== 'CANCELLED') {
            await saveFailureShot(page, opts.lang, opts.gameName).catch(() => {});
            const said = page.__pageErrors && page.__pageErrors.all;
            if (said && said.length) {
                console.error(`   ↳ ${opts.lang} page said:\n      ` + said.join('\n      '));
            }
        }
        throw e;
    } finally {
        await page.close().catch(() => {});
    }
}

async function runLangOnPage(page, {
    url, lang, workerId, presets, pagesCount, selectedPages, status,
    onScreenshot, enSocExtra, screenshotStartScreen, gameName, settleMs,
    textChecks, shots, startClick, loadTimeoutMs, separateSessions, clientId
}) {

    const isEnSoc = lang === 'en-soc' && enSocExtra;
    let pagesCounts = Number.isFinite(pagesCount) ? pagesCount : 10;
    if (isEnSoc) pagesCounts += 1;

    const finalUrl = buildFinalUrl(url, lang, workerId, separateSessions, clientId);
    const prefix = filePrefix(gameName);

    // load straight into the first preset's size so the game never lays out
    // against a viewport we are not going to screenshot
    await page.setViewportSize({ width: presets[0].width, height: presets[0].height });

    const platformError = watchPlatformErrors(page);
    page.__pageErrors = platformError;      // so the failure handler can print it

    await page.goto(finalUrl);

    await page.waitForLoadState('domcontentloaded');

    if (isAccessLogin(page.url())) throw new Error(accessError(page.url()));

    const loadedInMs = await waitForGameReady(
        page, platformError, loadTimeoutMs, status,
        secs => {
            const w = status.workers[workerId];
            // /cancel empties status.workers, so this can legitimately be gone
            if (w) w.mode = `loading ${secs}s / ${Math.round(loadTimeoutMs / 1000)}s`;
        }
    );
    console.log(`${lang} ready in ${(loadedInMs / 1000).toFixed(1)}s`);
    console.log(`${lang} asset packs: ${[...platformError.packs].sort().join(', ') || 'none seen'}`);

    await page.waitForFunction(() => {
        const c = document.querySelector('canvas');
        return c && c.width > 0;
    });

    await page.waitForTimeout(1000);

    const baseDir = path.join(__dirname, 'screenshots', lang);
    if (fs.existsSync(baseDir)) {
        fs.rmSync(baseDir, { recursive: true, force: true });
    }
    fs.mkdirSync(baseDir, { recursive: true });

    if (screenshotStartScreen) {
        if (startClick) await page.mouse.click(startClick.x, startClick.y);
        await page.waitForTimeout(3500);

        for (const preset of presets) {
            checkCancel(status);

            status.workers[workerId] = {
                lang,
                mode: `start · ${preset.orientation} ${preset.label}`
            };

            const dir = path.join(
                baseDir,
                'startscreen',
                `${preset.orientation}_${preset.id}`
            );
            fs.mkdirSync(dir, { recursive: true });

            await applyPreset(page, preset, settleMs);

            for (let s = 1; s <= 3; s++) {
                const name = `${prefix}${lang}_${preset.orientation}_${preset.id}_startscreen_${s}.png`;

                if (textChecks && s === 1) {
                    const snap = await collectTexts(page);
                    shots.push({
                        lang,
                        orientation: preset.orientation,
                        ratio: preset.id,
                        page: s,
                        kind: 'startscreen',
                        file: name,
                        url: `/file/${lang}/startscreen/${preset.orientation}_${preset.id}/${name}`,
                        viewport: snap.viewport || { w: preset.width, h: preset.height },
                        items: snap.items,
                        images: snap.images,
                        skipped: snap.skipped
                    });
                }

                await page.screenshot({ path: path.join(dir, name) });
                onScreenshot?.();
                if (s < 3) await page.waitForTimeout(600);
            }
        }
    }

    await skipStartScreen(page);

    for (let p = 0; p < presets.length; p++) {
        const preset = presets[p];
        checkCancel(status);

        status.workers[workerId] = {
            lang,
            mode: `${preset.orientation} ${preset.label}`
        };

        const dir = path.join(baseDir, preset.orientation, preset.id);
        fs.mkdirSync(dir, { recursive: true });

        await applyPreset(page, preset, settleMs);

        if (p === 0) {
            await page.evaluate(() => {
                GR.UI.view.rules_menu.visible(true);
            });
            await page.waitForTimeout(50);
        }

        const realPagesCount = await page.evaluate(() => {
            try {
                const vals = GR.UI.view.rules_menu.values();
                return Array.isArray(vals) ? vals.length : null;
            } catch (e) {
                return null;
            }
        });

        const totalPages = realPagesCount || pagesCounts;

        for (let i = 1; i <= totalPages; i++) {
            checkCancel(status);

            const shouldScreenshot =
                !selectedPages || selectedPages.length === 0
                || selectedPages.includes(i);

            if (shouldScreenshot) {
                const name = `${prefix}${lang}_${preset.orientation}_${preset.id}_page-${i}.png`;

                if (textChecks) {
                    const snap = await collectTexts(page);
                    shots.push({
                        lang,
                        orientation: preset.orientation,
                        ratio: preset.id,
                        page: i,
                        kind: 'page',
                        file: name,
                        url: `/file/${lang}/${preset.orientation}/${preset.id}/${name}`,
                        viewport: snap.viewport || { w: preset.width, h: preset.height },
                        items: snap.items,
                        images: snap.images,
                        skipped: snap.skipped
                    });
                }

                await page.screenshot({ path: path.join(dir, name) });

                if (onScreenshot) {
                    onScreenshot();
                }
            }

            if (i < totalPages) {
                await page.evaluate(() => {
                    GR.UI.view.rules_menu.down.click();
                });
                await page.waitForTimeout(50);
            }
        }

        const hasNextPreset = p < presets.length - 1;

        if (hasNextPreset) {
            // wrap the rules menu back around to page 1 for the next preset
            await page.evaluate(() => {
                GR.UI.view.rules_menu.down.click();
            });
            await page.waitForTimeout(50);
        }
    }

    console.log(`${lang} finished`);
}

function checkCancel(status) {
    if (status.cancel) {
        throw new Error('CANCELLED');
    }
}

function chunkArray(arr, chunks) {
    const result = Array.from({ length: chunks }, () => []);

    arr.forEach((item, i) => {
        result[i % chunks].push(item);
    });

    return result;
}

function buildFinalUrl(url, lang, workerId, separateSessions, clientId, assetMode) {
    const u = new URL(url);

    u.searchParams.set('lang', lang);

    if (assetMode === 'LOW') {
        for (const key of ASSET_MODE_PARAMS) u.searchParams.set(key, 'LOW');
    }

    const token = u.searchParams.get('token');

    if (separateSessions && token && token.includes('@')) {
        u.searchParams.set('token', token.replace('@', `${clientId}w${workerId}@`));
    }

    return u.toString();
}

async function runJob(config, status, browsers) {

    const workersCount = (config.separateSessions === false)
        ? 1
        : Math.min(
            config.workers || 1,
            4,
            config.langs.length
        );

    const langs = config.langs || ['en'];

    const presets = buildPresets(config);
    const settleMs = Number.isFinite(config.settleMs) ? config.settleMs : 250;
    const textChecks = config.textChecks !== false;
    const shots = [];
    const failures = [];

    const separateSessions = config.separateSessions !== false;
    const clientId = getClientId();

    const loadTimeoutMs = Number.isFinite(config.loadTimeoutMs) ? config.loadTimeoutMs : 90000;

    // no pre-shot click unless a run explicitly asks for one
    const startClick = (Number.isFinite(config.startClickX) && Number.isFinite(config.startClickY))
        ? { x: config.startClickX, y: config.startClickY }
        : null;

    console.log(
        'presets:',
        presets.map(p => `${p.orientation} ${p.label} → ${p.width}x${p.height}`).join(', ')
    );

    const chunks = chunkArray(langs, workersCount);

    let totalTasks = 0;

    for (const lang of langs) {
        const pagesCount =
            lang === 'en-soc' && config.enSocExtra
                ? config.pagesCount + 1
                : config.pagesCount;

        const effectivePages =
            config.pages && config.pages.length
                ? config.pages.length
                : pagesCount;

        totalTasks += effectivePages * presets.length;

        if (config.screenshotStartScreen) totalTasks += presets.length * 3;
    }

    status.total = totalTasks;
    status.presets = presets.map(p => ({
        id: p.id,
        label: p.label,
        orientation: p.orientation,
        width: p.width,
        height: p.height
    }));

    let completedTasks = 0;

    await Promise.all(
        chunks.map(async (chunk, workerId) => {

            const browser = await chromium.launch({
                channel: 'chrome',
                headless: config.headless ?? true,
                args: [
                    '--disable-dev-shm-usage',
                    '--no-sandbox',
                    '--disable-setuid-sandbox',
                ]
            });
            browsers.push(browser);

            const context = await browser.newContext({ extraHTTPHeaders: accessHeaders(), ...sessionOption() });

            try {
                for (const lang of chunk) {
                    status.workers[workerId] = {
                        lang,
                        mode: ''
                    };

                    const langOpts = {
                        url: config.url,
                        lang,
                        workerId,
                        presets,
                        pagesCount: config.pagesCount,
                        selectedPages: config.pages,
                        status,
                        enSocExtra: config.enSocExtra,
                        screenshotStartScreen: config.screenshotStartScreen,
                        gameName: config.gameName,
                        settleMs,
                        textChecks,
                        shots,
                        startClick,
                        loadTimeoutMs,
                        separateSessions,
                        clientId,
                        onScreenshot: () => {
                            completedTasks++;
                            if (completedTasks > totalTasks) {
                                completedTasks = totalTasks;
                            }
                            status.progress = Math.min(
                                100,
                                Math.round((completedTasks / totalTasks) * 100)
                            );
                        }
                    };

                    let lastError = null;

                    // A refusal with a tagged token leaves one question open that
                    // only the platform can answer: would it have taken the plain
                    // one? So the second attempt asks, instead of failing the same
                    // way twice and leaving a human to toggle a checkbox.
                    let droppedTag = false;

                    for (let attempt = 1; attempt <= ATTEMPTS_PER_LANG; attempt++) {
                        const retryUntagged =
                            attempt > 1
                            && separateSessions
                            && lastError
                            && /platform refused the session/.test(lastError.message);

                        if (retryUntagged) {
                            droppedTag = true;
                            console.error(`   ↳ ${lang}: retrying with an untagged token`);
                        }

                        try {
                            await runForLang(context, {
                                ...langOpts,
                                separateSessions: retryUntagged ? false : separateSessions
                            });
                            if (droppedTag) {
                                console.error(
                                    `   ↳ ${lang}: the untagged token was accepted — `
                                    + `${config.gameName} refuses the worker tag. Turn OFF `
                                    + `"Separate session per worker" for it (that run uses 1 worker).`
                                );
                            }
                            lastError = null;
                            break;
                        } catch (e) {
                            if (e.message === 'CANCELLED') throw e;

                            lastError = e;
                            console.error(
                                `✖ ${lang}: attempt ${attempt}/${ATTEMPTS_PER_LANG}`
                                + `${retryUntagged ? ' (untagged)' : ''} failed — ${e.message}`
                            );
                            // a broken pack fails the same way every time — no point loading it again
                            if (/game assets failed to load/.test(e.message)) break;
                        }
                    }

                    if (lastError) {
                        // A refusal says the platform would not open THIS session,
                        // not why. So state which token shapes were actually tried
                        // — guessing the cause here is how the bell_bang hunt went
                        // wrong three times.
                        if (/platform refused the session/.test(lastError.message)) {
                            const tried = droppedTag
                                ? 'tagged and untagged tokens both refused — not the worker tag'
                                : `token used: ${separateSessions ? 'tagged per worker' : 'untagged'}`;
                            lastError = new Error(`${lastError.message} (${tried})`);
                        }

                        failures.push({ lang, message: lastError.message });
                        status.failed = failures.map(f => f.lang);
                        console.error(`✖ ${lang}: giving up, moving on`);
                    }
                }

            } finally {
                delete status.workers[workerId];
                await context.close().catch(() => {});
                await Promise.race([
                    browser.close(),
                    new Promise(res => setTimeout(res, 3000))
                ]).catch(console.error);
            }
        })
    );

    if (failures.length) {
        console.error(
            `\n⚠️  ${failures.length} language(s) did not complete:\n`
            + failures.map(f => `   · ${f.lang} — ${f.message}`).join('\n')
        );
    }

    return { shots, failures };
}

module.exports = {
    runJob, buildPresets,
    // shared with formatCheck.js
    watchPlatformErrors, waitForGameReady, buildFinalUrl, forceFormatInit, checkCancel, getClientId,
};
