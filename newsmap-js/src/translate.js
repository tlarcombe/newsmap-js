import { useEffect, useState } from 'react';

/*
 * Headline translation via Google's unofficial translate endpoint.
 *
 * Requests go out from the visitor's browser (and therefore their IP), so this
 * module is deliberately frugal: Google flags IPs that burst hundreds of
 * requests, and then serves its "unusual traffic" page for news.google.com too.
 *
 *  - Only visible headlines are translated (callers pass what is on screen).
 *  - At most MAX_CONCURRENT requests are in flight at once.
 *  - Results persist in localStorage, so reloads and other tabs reuse them.
 *  - Any refusal (429 / non-JSON) starts a cooldown, shared across tabs,
 *    during which no requests are made at all.
 */

const ENDPOINT = 'https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=en&dt=t&q=';
const MAX_CONCURRENT = 4;
const CACHE_KEY = 'newsmap.translations.v1';
const COOLDOWN_KEY = 'newsmap.translations.cooldownUntil';
const CACHE_MAX_ENTRIES = 3000;
const COOLDOWN_MS = 30 * 60 * 1000;

/** @type {Map<string, string>} */
const cache = loadCache();

/** Translated outputs, so already-English results are never sent back. */
const outputs = new Set(cache.values());

/** @type {Map<string, Promise<string>>} */
const inFlight = new Map();

/** @type {(() => void)[]} */
const waiting = [];
let active = 0;

/** @returns {Map<string, string>} */
function loadCache() {
    try {
        const raw = localStorage.getItem(CACHE_KEY);
        const entries = raw ? JSON.parse(raw) : [];
        return new Map(Array.isArray(entries) ? entries : []);
    } catch {
        return new Map();
    }
}

let saveTimer = 0;
function scheduleSave() {
    if (saveTimer) return;
    saveTimer = window.setTimeout(() => {
        saveTimer = 0;
        try {
            const entries = [...cache.entries()].slice(-CACHE_MAX_ENTRIES);
            localStorage.setItem(CACHE_KEY, JSON.stringify(entries));
        } catch {
            // Storage full or unavailable: keep the in-memory cache only.
        }
    }, 1000);
}

function cooldownUntil() {
    try {
        return Number(localStorage.getItem(COOLDOWN_KEY)) || 0;
    } catch {
        return 0;
    }
}

function startCooldown() {
    try {
        localStorage.setItem(COOLDOWN_KEY, String(Date.now() + COOLDOWN_MS));
    } catch {
        // ignore
    }
    console.warn(`Translation paused for ${COOLDOWN_MS / 60000} minutes: Google refused the request.`);
}

export function isCoolingDown() {
    return Date.now() < cooldownUntil();
}

/** @param {string} text */
export function getCachedTranslation(text) {
    return cache.get(text);
}

/**
 * @template T
 * @param {() => Promise<T>} task
 * @returns {Promise<T>}
 */
async function withSlot(task) {
    if (active >= MAX_CONCURRENT) {
        await new Promise(resolve => waiting.push(() => resolve(undefined)));
    }
    active++;
    try {
        return await task();
    } finally {
        active--;
        waiting.shift()?.();
    }
}

/**
 * Translate one piece of text to English. Resolves to the original text if
 * translation is unavailable; never rejects.
 * @param {string} text
 * @returns {Promise<string>}
 */
export function translateText(text) {
    if (!text || !text.trim()) return Promise.resolve(text);

    const cached = cache.get(text);
    if (cached !== undefined) return Promise.resolve(cached);
    if (outputs.has(text)) return Promise.resolve(text);

    const pending = inFlight.get(text);
    if (pending) return pending;

    const promise = withSlot(async () => {
        // Checked inside the slot so queued requests stop once a refusal lands.
        if (isCoolingDown()) return text;

        try {
            const r = await fetch(ENDPOINT + encodeURIComponent(text));
            if (!r.ok) {
                if (r.status === 429 || r.status === 403 || r.status >= 500) startCooldown();
                return text;
            }
            const data = await r.json();
            const translated = data[0].map((/** @type {any[]} */ t) => t[0]).join('');
            cache.set(text, translated);
            outputs.add(translated);
            scheduleSave();
            return translated;
        } catch {
            // Network error, CORS-blocked "Sorry" page, or non-JSON body.
            startCooldown();
            return text;
        }
    }).finally(() => inFlight.delete(text));

    inFlight.set(text, promise);
    return promise;
}

/*
 * Languages with a dedicated translation API behind our own server
 * (server.js -> translate-server.js). These never touch Google from the
 * browser; other languages fall back to the throttled Google path above.
 */
const SERVER_LANGS = new Set(['el', 'lt', 'ru', 'uk', 'de', 'fr']);
const SERVER_BATCH = 100;

/**
 * Language code of an edition id such as "GR_el" or "TW_zh-Hant".
 * @param {string} edition
 */
export function editionLanguage(edition) {
    return (edition.split('_')[1] || '').split('-')[0].toLowerCase();
}

/**
 * Link that opens a Google News article as an English, Google-translated page.
 * The server resolves the publisher URL first (Translate can't follow Google
 * News redirects).
 * @param {string} url
 */
export function translatedLink(url) {
    return url && url.startsWith('https://news.google.com/')
        ? '/translate-api/open?url=' + encodeURIComponent(url)
        : url;
}

/**
 * @param {string} lang
 * @param {string[]} texts
 */
async function translateViaServer(lang, texts) {
    for (let i = 0; i < texts.length; i += SERVER_BATCH) {
        const batch = texts.slice(i, i + SERVER_BATCH);
        try {
            const r = await fetch('/translate-api/headlines', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ lang, texts: batch }),
            });
            if (!r.ok) throw new Error('HTTP ' + r.status);
            const { translations } = await r.json();
            batch.forEach((t, j) => {
                const tr = translations[j];
                if (typeof tr === 'string' && tr) {
                    cache.set(t, tr);
                    outputs.add(tr);
                }
            });
            scheduleSave();
        } catch (e) {
            console.warn('Headline translation failed:', e);
            return;
        }
    }
}

/**
 * React hook: returns a lookup from original text to its translation for the
 * given texts. Untranslated texts are fetched in the background; the returned
 * function falls back to the original until a translation arrives.
 * @param {string[]} texts
 * @param {boolean} enabled
 * @param {string} lang language of the texts (see editionLanguage)
 * @returns {(text: string) => string}
 */
export function useTranslations(texts, enabled, lang) {
    const [, setVersion] = useState(0);
    const [retry, setRetry] = useState(0);
    const key = enabled ? lang + '\u0000' + texts.join('\u0000') : '';
    const viaServer = SERVER_LANGS.has(lang);

    useEffect(() => {
        if (!enabled) return;

        const missing = [...new Set(texts)].filter(t => t && t.trim() && !cache.has(t) && !outputs.has(t));
        if (missing.length === 0) return;

        if (!viaServer && isCoolingDown()) {
            // Try again once the Google pause is over.
            const id = setTimeout(() => setRetry(v => v + 1), cooldownUntil() - Date.now() + 1000);
            return () => clearTimeout(id);
        }

        let live = true;
        const work = viaServer
            ? translateViaServer(lang, missing)
            : Promise.all(missing.map(translateText));
        work.then(() => {
            if (live) setVersion(v => v + 1);
        });
        return () => { live = false; };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [key, retry]);

    return text => (enabled && cache.get(text)) || text;
}
