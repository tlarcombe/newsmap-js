/*
 * Server-side translation helpers for NewsMap.
 *
 *  POST /translate-api/headlines  {lang, texts[]} -> {translations[]}
 *    Translates headlines to English with the dedicated OPUS-MT pair APIs
 *    (gren/lten/ruen/uaen/deen/fren.4sqcapital.com). The API key stays on
 *    the server (TRANSLATE_API_KEY). Results are cached in memory.
 *
 *  GET /translate-api/open?url=<news.google.com article URL>
 *    Resolves a Google News article link to the publisher's URL, then
 *    redirects to Google Translate's proxied English view of that page.
 *    Falls back to redirecting to the original link if resolution fails.
 */
const express = require("express");

const PAIRS = { el: "gren", lt: "lten", ru: "ruen", uk: "uaen", de: "deen", fr: "fren" };
const MAX_TEXTS = 120;
const MAX_TEXT_LENGTH = 400;
const MAX_BATCH_CHARS = 18000;
const CACHE_MAX = 20000;
const TRANSLATE_TIMEOUT_MS = 120 * 1000;
const RESOLVE_TIMEOUT_MS = 15 * 1000;
const RATE_WINDOW_MS = 60 * 1000;
const RATE_MAX = 30;

const API_KEY = process.env.TRANSLATE_API_KEY || "";

/** Simple LRU on top of Map insertion order. */
function makeCache(max) {
  const m = new Map();
  return {
    get(k) {
      if (!m.has(k)) return undefined;
      const v = m.get(k);
      m.delete(k);
      m.set(k, v);
      return v;
    },
    set(k, v) {
      m.delete(k);
      m.set(k, v);
      if (m.size > max) m.delete(m.keys().next().value);
    },
  };
}

const headlineCache = makeCache(CACHE_MAX);
const linkCache = makeCache(5000);

/** Per-IP fixed-window rate limit. */
const hits = new Map();
function rateLimit(req, res, next) {
  const now = Date.now();
  // Apache appends the real client IP last; earlier entries are client-supplied.
  const ip = req.headers["x-forwarded-for"]?.split(",").pop().trim() || req.ip;
  const h = hits.get(ip);
  if (!h || now - h.start > RATE_WINDOW_MS) {
    hits.set(ip, { start: now, count: 1 });
  } else if (++h.count > RATE_MAX) {
    return res.status(429).json({ error: "rate_limited" });
  }
  if (hits.size > 10000) hits.clear();
  next();
}

async function callPair(lang, text) {
  const r = await fetch(`https://${PAIRS[lang]}.4sqcapital.com/translate`, {
    method: "POST",
    headers: { Authorization: `Bearer ${API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ text }),
    signal: AbortSignal.timeout(TRANSLATE_TIMEOUT_MS),
  });
  if (!r.ok) throw new Error(`${PAIRS[lang]} HTTP ${r.status}`);
  const data = await r.json();
  if (typeof data.translation !== "string") throw new Error(`${PAIRS[lang]} bad response`);
  return data.translation;
}

/** Translate texts in as few requests as possible, one line per headline. */
async function translateBatch(lang, texts) {
  const out = [];
  let chunk = [];
  let size = 0;
  const flush = async () => {
    if (chunk.length === 0) return;
    const lines = (await callPair(lang, chunk.join("\n"))).split("\n");
    if (lines.length === chunk.length) {
      out.push(...lines.map(l => l.trim()));
    } else {
      // Line structure not preserved: fall back to one request per headline.
      for (const t of chunk) out.push((await callPair(lang, t)).trim());
    }
    chunk = [];
    size = 0;
  };
  for (const t of texts) {
    if (size + t.length + 1 > MAX_BATCH_CHARS) await flush();
    chunk.push(t);
    size += t.length + 1;
  }
  await flush();
  return out;
}

async function handleHeadlines(req, res) {
  const { lang, texts } = req.body || {};
  if (!Object.hasOwn(PAIRS, lang)) {
    return res.status(400).json({ error: "unsupported_lang" });
  }
  if (!Array.isArray(texts) || texts.length === 0 || texts.length > MAX_TEXTS ||
    !texts.every(t => typeof t === "string" && t.trim() && t.length <= MAX_TEXT_LENGTH)) {
    return res.status(400).json({ error: "invalid_input" });
  }
  if (!API_KEY) {
    return res.status(503).json({ error: "not_configured" });
  }

  const clean = texts.map(t => t.replace(/\s+/g, " ").trim());
  const missing = [...new Set(clean.filter(t => headlineCache.get(`${lang}\0${t}`) === undefined))];

  try {
    if (missing.length > 0) {
      const translated = await translateBatch(lang, missing);
      missing.forEach((t, i) => headlineCache.set(`${lang}\0${t}`, translated[i]));
    }
    res.json({ translations: clean.map(t => headlineCache.get(`${lang}\0${t}`) ?? t) });
  } catch (e) {
    console.error("headline translation failed:", e.message);
    res.status(502).json({ error: "translation_failed" });
  }
}

/** Google News article URL -> publisher URL (same method as googlenewsdecoder). */
async function resolveGoogleNewsUrl(articleUrl) {
  const id = new URL(articleUrl).pathname.split("/").pop();
  const page = await (await fetch(`https://news.google.com/rss/articles/${id}`, {
    signal: AbortSignal.timeout(RESOLVE_TIMEOUT_MS),
  })).text();
  const sig = page.match(/data-n-a-sg="([^"]+)"/)?.[1];
  const ts = page.match(/data-n-a-ts="([^"]+)"/)?.[1];
  if (!sig || !ts) throw new Error("no signature on article page");

  const inner = JSON.stringify(["garturlreq",
    [["X", "X", ["X", "X"], null, null, 1, 1, "US:en", null, 1, null, null, null, null, null, 0, 1], "X", "X", 1, [1, 1, 1], 1, 1, null, 0, 0, null, 0],
    id, Number(ts), sig]);
  const r = await fetch("https://news.google.com/_/DotsSplashUi/data/batchexecute", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
    body: "f.req=" + encodeURIComponent(JSON.stringify([[["Fbv4je", inner, null, "generic"]]])),
    signal: AbortSignal.timeout(RESOLVE_TIMEOUT_MS),
  });
  const line = (await r.text()).split("\n").find(l => l.includes("garturlres"));
  if (!line) throw new Error(`batchexecute HTTP ${r.status}, no result`);
  const real = JSON.parse(JSON.parse(line)[0][2])[1];
  if (typeof real !== "string" || !/^https?:\/\//.test(real)) throw new Error("bad decoded URL");
  return real;
}

function isGoogleNewsArticle(u) {
  try {
    const url = new URL(u);
    return url.protocol === "https:" && url.hostname === "news.google.com" &&
      /^\/(rss\/)?articles\/[\w-]+$/.test(url.pathname);
  } catch {
    return false;
  }
}

async function handleOpen(req, res) {
  const url = String(req.query.url || "");
  if (!isGoogleNewsArticle(url)) {
    return res.status(400).send("Unsupported URL");
  }
  try {
    let real = linkCache.get(url);
    if (!real) {
      real = await resolveGoogleNewsUrl(url);
      linkCache.set(url, real);
    }
    res.redirect(302, "https://translate.google.com/translate?sl=auto&tl=en&hl=en&u=" + encodeURIComponent(real));
  } catch (e) {
    console.error("article resolve failed:", e.message);
    res.redirect(302, url);
  }
}

const router = express.Router();
router.post("/headlines", rateLimit, express.json({ limit: "64kb" }), handleHeadlines);
router.get("/open", rateLimit, handleOpen);

module.exports = { translateRouter: router, PAIRS };
