'use strict';
/*
 * Datos históricos gratuitos de mercado (Yahoo Finance v8/v1) y tipos de cambio
 * oficiales del BCE (Frankfurter), con caché local incremental en JSON
 * (`data/market-history.json`) y reconstrucción diaria de la cartera para
 * calcular el TTWROR real encadenado por flujos de caja.
 *
 * Cero dependencias externas: usa el `fetch` nativo de Node.js.
 */

const fs = require('fs');
const path = require('path');
const {
  round2, round4, isIsoDate, isoToMs, todayIso, DAY_MS,
  contributionFlows, portfolioValuationDate, annualizeReturnPct,
} = require('./calc');
const { C, deriveDegiro, dmyToIso, esNum } = require('./degiro');

const YAHOO_HOSTS = [
  'https://query1.finance.yahoo.com',
  'https://query2.finance.yahoo.com',
];
const FRANKFURTER_HOSTS = [
  { base: 'https://api.frankfurter.dev/v1', mode: 'v1' },
  { base: 'https://api.frankfurter.app', mode: 'legacy' },
];
const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const DEFAULT_TIMEOUT_MS = 15000;

/* ---------- mapeo de símbolos e ISINs a Yahoo Finance ---------- */

const ISIN_TO_YAHOO = {
  // Ejemplos genéricos de referencia (los símbolos propios se configuran en config.json)
  US5949181045: 'MSFT',
  US02079K3059: 'GOOGL',
};

const SYMBOL_OVERRIDES = {};

const SUFFIX_MAP = {
  '.AMS': '.AS',
  '.TRV': '.V',
  '.TRT': '.TO',
  '.TOR': '.TO',
  '.LON': '.L',
  '.PAR': '.PA',
  '.STO': '.ST',
  '.ATH': '.AT',
  '.MAD': '.MC',
  '.FRK': '.F',
  '.DEX': '.DE',
  '.XETRA': '.DE',
  '.MIL': '.MI',
  '.ASX': '.AX',
};

const ISIN_RE = /^[A-Z]{2}[A-Z0-9]{9}[0-9]$/;

/**
 * Convierte un símbolo de Alpha Vantage / bróker y/o ISIN al ticker de Yahoo Finance.
 * Devuelve string en mayúsculas o `null` si no se puede determinar.
 */
function toYahooSymbol(avOrBrokerSymbol, isin) {
  const cleanIsin = isin ? String(isin).trim().toUpperCase() : '';
  const rawSym = avOrBrokerSymbol ? String(avOrBrokerSymbol).trim().toUpperCase() : '';

  // 1. Overrides explícitos de alias de bróker / proxy Alpha Vantage
  if (rawSym && SYMBOL_OVERRIDES[rawSym]) {
    return SYMBOL_OVERRIDES[rawSym];
  }

  // 2. Si el símbolo es en realidad un ISIN, resolver por tabla de ISINs
  if (rawSym && ISIN_RE.test(rawSym)) {
    if (ISIN_TO_YAHOO[rawSym]) return ISIN_TO_YAHOO[rawSym];
    if (cleanIsin && ISIN_TO_YAHOO[cleanIsin]) return ISIN_TO_YAHOO[cleanIsin];
    return null;
  }

  // 3. Si tenemos ISIN conocido y no hay símbolo (o el ISIN tiene mapeo canónico prioritario)
  if (cleanIsin && ISIN_TO_YAHOO[cleanIsin]) {
    if (!rawSym) return ISIN_TO_YAHOO[cleanIsin];
    // Si rawSym coincide con un sufijo AV/bróker o es el ticker del bróker, usar mapeo canónico si difiere en bolsa
    const dotIdx = rawSym.lastIndexOf('.');
    if (dotIdx > 0) {
      const suffix = rawSym.slice(dotIdx);
      if (SUFFIX_MAP[suffix]) {
        const translated = rawSym.slice(0, dotIdx) + SUFFIX_MAP[suffix];
        if (translated === ISIN_TO_YAHOO[cleanIsin]) return translated;
      }
    }
    return ISIN_TO_YAHOO[cleanIsin];
  }

  if (!rawSym) return null;

  // 4. Traducción genérica de sufijo Alpha Vantage -> Yahoo Finance
  const dotIdx = rawSym.lastIndexOf('.');
  if (dotIdx > 0) {
    const base = rawSym.slice(0, dotIdx);
    const suffix = rawSym.slice(dotIdx);
    if (SUFFIX_MAP[suffix]) return base + SUFFIX_MAP[suffix];
  }

  return rawSym;
}

/* ---------- utilidades de fechas y HTTP ---------- */

function addDays(iso, days) {
  return new Date(isoToMs(iso) + days * DAY_MS).toISOString().slice(0, 10);
}

function isoToUnixSec(iso) {
  return Math.floor(isoToMs(iso) / 1000);
}

function unixToLocalIso(sec, gmtoffset) {
  const offset = typeof gmtoffset === 'number' && isFinite(gmtoffset) ? gmtoffset : 0;
  return new Date((sec + offset) * 1000).toISOString().slice(0, 10);
}

async function fetchJsonWithTimeout(url, opts) {
  const fetchFn = (opts && opts.fetchFn) || globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    throw new Error('fetch no disponible en este entorno de Node.js');
  }
  const timeoutMs = (opts && opts.timeoutMs) || DEFAULT_TIMEOUT_MS;
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const res = await fetchFn(url, {
      headers: {
        'User-Agent': (opts && opts.userAgent) || DEFAULT_UA,
        'Accept': 'application/json',
      },
      signal: controller ? controller.signal : undefined,
    });
    if (!res || !res.ok) {
      const status = res ? res.status : 0;
      throw new Error(`HTTP ${status} en ${url}`);
    }
    return await res.json();
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function fetchYahooJson(pathAndQuery, opts) {
  let lastErr = null;
  for (const host of YAHOO_HOSTS) {
    try {
      return await fetchJsonWithTimeout(host + pathAndQuery, opts);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('No se pudo contactar con Yahoo Finance');
}

function normalizeYahooCurrency(cur) {
  const raw = String(cur || '').trim();
  if (raw === 'GBp' || raw === 'GBX') return { currency: 'GBP', scale: 0.01 };
  return { currency: raw.toUpperCase() || 'USD', scale: 1 };
}

/* ---------- cliente Yahoo Finance ---------- */

/**
 * Descarga cierres diarios históricos de un ticker desde Yahoo Finance v8 chart API.
 * Devuelve `{ symbol, currency, closes: { 'YYYY-MM-DD': number }, splits: { 'YYYY-MM-DD': ratio }, lastDate, regularMarketPrice, regularMarketDate }`.
 */
async function fetchDailyHistory(symbol, opts) {
  opts = opts || {};
  const sym = String(symbol || '').trim();
  if (!sym) throw new Error('Símbolo vacío en fetchDailyHistory');

  const fromDate = isIsoDate(opts.fromDate) ? opts.fromDate : '2020-01-01';
  const toDate = isIsoDate(opts.toDate) ? opts.toDate : todayIso();
  const period1 = isoToUnixSec(fromDate);
  const period2 = isoToUnixSec(addDays(toDate, 1));

  const qs = `period1=${period1}&period2=${period2}&interval=1d&events=splits&includeAdjustedClose=true`;
  const json = await fetchYahooJson(`/v8/finance/chart/${encodeURIComponent(sym)}?${qs}`, opts);

  const chart = json && json.chart;
  if (chart && chart.error) {
    throw new Error(`Yahoo Finance (${sym}): ${chart.error.description || chart.error.code || 'error'}`);
  }
  const result = chart && Array.isArray(chart.result) ? chart.result[0] : null;
  if (!result || !result.meta) {
    throw new Error(`Yahoo Finance (${sym}): respuesta sin datos`);
  }

  const meta = result.meta;
  const { currency, scale } = normalizeYahooCurrency(meta.currency);
  const gmtoffset = typeof meta.gmtoffset === 'number' ? meta.gmtoffset : 0;

  const timestamps = Array.isArray(result.timestamp) ? result.timestamp : [];
  const quoteObj = result.indicators && Array.isArray(result.indicators.quote) ? result.indicators.quote[0] : null;
  const rawCloses = quoteObj && Array.isArray(quoteObj.close) ? quoteObj.close : [];
  const adjObj = result.indicators && Array.isArray(result.indicators.adjclose) ? result.indicators.adjclose[0] : null;
  const rawAdj = adjObj && Array.isArray(adjObj.adjclose) ? adjObj.adjclose : [];

  const closes = {};
  const adjCloses = {};
  let lastDate = null;
  for (let i = 0; i < timestamps.length; i++) {
    const ts = timestamps[i];
    const c = rawCloses[i];
    if (typeof ts !== 'number' || typeof c !== 'number' || !isFinite(c) || c <= 0) continue;
    const iso = unixToLocalIso(ts, gmtoffset);
    closes[iso] = round4(c * scale);
    const ac = rawAdj[i];
    adjCloses[iso] = (typeof ac === 'number' && isFinite(ac) && ac > 0) ? round4(ac * scale) : closes[iso];
    if (!lastDate || iso > lastDate) lastDate = iso;
  }

  const splits = {};
  const rawSplits = result.events && result.events.splits ? result.events.splits : null;
  if (rawSplits && typeof rawSplits === 'object') {
    for (const ev of Object.values(rawSplits)) {
      if (!ev || typeof ev.date !== 'number') continue;
      const num = Number(ev.numerator);
      const den = Number(ev.denominator);
      if (isFinite(num) && isFinite(den) && num > 0 && den > 0) {
        const sIso = unixToLocalIso(ev.date, gmtoffset);
        splits[sIso] = num / den;
      }
    }
  }

  const regPrice = typeof meta.regularMarketPrice === 'number' && isFinite(meta.regularMarketPrice)
    ? round4(meta.regularMarketPrice * scale)
    : (lastDate ? closes[lastDate] : null);
  const regDate = typeof meta.regularMarketTime === 'number' && isFinite(meta.regularMarketTime)
    ? unixToLocalIso(meta.regularMarketTime, gmtoffset)
    : lastDate;

  return {
    symbol: meta.symbol || sym,
    currency,
    closes,
    adjCloses,
    splits,
    lastDate,
    regularMarketPrice: regPrice,
    regularMarketDate: regDate,
  };
}

/**
 * Obtiene la última cotización de un ticker vía Yahoo Finance v8 chart (`range=5d`).
 */
async function quote(symbol, opts) {
  opts = opts || {};
  const sym = String(symbol || '').trim();
  if (!sym) throw new Error('Símbolo vacío en quote');

  const json = await fetchYahooJson(`/v8/finance/chart/${encodeURIComponent(sym)}?range=5d&interval=1d`, opts);
  const chart = json && json.chart;
  if (chart && chart.error) {
    throw new Error(`Yahoo Finance (${sym}): ${chart.error.description || chart.error.code || 'error'}`);
  }
  const result = chart && Array.isArray(chart.result) ? chart.result[0] : null;
  if (!result || !result.meta) {
    throw new Error(`Yahoo Finance (${sym}): sin cotización`);
  }
  const meta = result.meta;
  const { currency, scale } = normalizeYahooCurrency(meta.currency);
  const gmtoffset = typeof meta.gmtoffset === 'number' ? meta.gmtoffset : 0;

  let price = typeof meta.regularMarketPrice === 'number' && isFinite(meta.regularMarketPrice)
    ? round4(meta.regularMarketPrice * scale)
    : null;
  let date = typeof meta.regularMarketTime === 'number' && isFinite(meta.regularMarketTime)
    ? unixToLocalIso(meta.regularMarketTime, gmtoffset)
    : null;

  if (price == null) {
    const timestamps = Array.isArray(result.timestamp) ? result.timestamp : [];
    const rawCloses = result.indicators && result.indicators.quote && result.indicators.quote[0]
      ? result.indicators.quote[0].close || []
      : [];
    for (let i = timestamps.length - 1; i >= 0; i--) {
      if (typeof rawCloses[i] === 'number' && isFinite(rawCloses[i]) && rawCloses[i] > 0) {
        price = round4(rawCloses[i] * scale);
        date = unixToLocalIso(timestamps[i], gmtoffset);
        break;
      }
    }
  }
  if (price == null) throw new Error(`Yahoo Finance (${sym}): precio no disponible`);

  const previousClose = typeof meta.chartPreviousClose === 'number' && isFinite(meta.chartPreviousClose)
    ? round4(meta.chartPreviousClose * scale)
    : null;

  return {
    symbol: meta.symbol || sym,
    price,
    currency,
    date: date || todayIso(),
    previousClose,
    shortName: meta.shortName || meta.longName || sym,
  };
}

/**
 * Busca tickers en Yahoo Finance v1 search API.
 */
async function searchSymbol(query, opts) {
  opts = opts || {};
  const q = String(query || '').trim();
  if (!q) return [];
  const json = await fetchYahooJson(`/v1/finance/search?q=${encodeURIComponent(q)}&quotesCount=10&newsCount=0`, opts);
  const quotes = Array.isArray(json && json.quotes) ? json.quotes : [];
  return quotes
    .filter((item) => item && item.symbol)
    .map((item) => ({
      symbol: String(item.symbol).trim().toUpperCase(),
      name: String(item.shortname || item.longname || item.symbol).trim(),
      exchange: String(item.exchange || item.exchDisp || '').trim(),
      type: String(item.quoteType || '').trim(),
      currency: item.currency ? String(item.currency).trim().toUpperCase() : '',
    }));
}

/* ---------- tipos de cambio históricos (Frankfurter BCE + fallback Yahoo) ---------- */

/**
 * Descarga tipos de cambio diarios EUR -> CUR (`1 EUR = X CUR`) en una sola
 * petición a Frankfurter (`api.frankfurter.dev` con fallback a `api.frankfurter.app`
 * y a Yahoo Finance `EUR{CUR}=X` si faltase alguna divisa).
 */
async function fetchFrankfurterFx(currencies, opts) {
  opts = opts || {};
  const cleanCurs = Array.from(new Set(
    (currencies || [])
      .map((c) => String(c || '').trim().toUpperCase())
      .filter((c) => /^[A-Z]{3}$/.test(c) && c !== 'EUR')
  )).sort();

  if (!cleanCurs.length) {
    return { ratesByCur: {}, lastDate: null, source: 'none' };
  }

  const fromDate = isIsoDate(opts.fromDate) ? opts.fromDate : '2020-01-01';
  const toDate = isIsoDate(opts.toDate) ? opts.toDate : '';
  const range = toDate ? `${fromDate}..${toDate}` : `${fromDate}..`;
  const listStr = cleanCurs.join(',');

  const ratesByCur = {};
  cleanCurs.forEach((c) => { ratesByCur[c] = {}; });
  let lastDate = null;
  let source = null;

  for (const host of FRANKFURTER_HOSTS) {
    const url = host.mode === 'v1'
      ? `${host.base}/${range}?base=EUR&symbols=${encodeURIComponent(listStr)}`
      : `${host.base}/${range}?from=EUR&to=${encodeURIComponent(listStr)}`;
    try {
      const json = await fetchJsonWithTimeout(url, opts);
      const rates = json && json.rates && typeof json.rates === 'object' ? json.rates : null;
      if (!rates) throw new Error('Respuesta Frankfurter sin campo rates');
      for (const [iso, dayMap] of Object.entries(rates)) {
        if (!isIsoDate(iso) || !dayMap || typeof dayMap !== 'object') continue;
        for (const cur of cleanCurs) {
          const v = dayMap[cur];
          if (typeof v === 'number' && isFinite(v) && v > 0) {
            ratesByCur[cur][iso] = round4(v);
            if (!lastDate || iso > lastDate) lastDate = iso;
          }
        }
      }
      source = host.base;
      break;
    } catch (_) {
      // probar siguiente host
    }
  }

  // Fallback a Yahoo Finance EUR{CUR}=X para cualquier divisa que no viniera en Frankfurter
  for (const cur of cleanCurs) {
    if (Object.keys(ratesByCur[cur]).length > 0) continue;
    try {
      const yh = await fetchDailyHistory(`EUR${cur}=X`, {
        fromDate,
        toDate: toDate || todayIso(),
        fetchFn: opts.fetchFn,
        timeoutMs: opts.timeoutMs,
      });
      if (yh && yh.closes) {
        Object.assign(ratesByCur[cur], yh.closes);
        if (yh.lastDate && (!lastDate || yh.lastDate > lastDate)) lastDate = yh.lastDate;
        source = source ? `${source}+yahoo` : 'yahoo';
      }
    } catch (_) {
      // dejar vacío; se reportará si hace falta
    }
  }

  return { ratesByCur, lastDate, source: source || 'none' };
}

/* ---------- caché local persistente (data/market-history.json) ---------- */

function emptyCache() {
  return {
    version: 1,
    updated_at: null,
    symbols: {},
    isinToYahoo: {},
    fx: {},
    fxLastDate: null,
  };
}

function loadCache(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return emptyCache();
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!raw || typeof raw !== 'object') return emptyCache();
    return {
      version: raw.version || 1,
      updated_at: raw.updated_at || null,
      symbols: raw.symbols && typeof raw.symbols === 'object' ? raw.symbols : {},
      isinToYahoo: raw.isinToYahoo && typeof raw.isinToYahoo === 'object' ? raw.isinToYahoo : {},
      fx: raw.fx && typeof raw.fx === 'object' ? raw.fx : {},
      fxLastDate: raw.fxLastDate || null,
    };
  } catch (_) {
    return emptyCache();
  }
}

function saveCache(filePath, cache) {
  if (!filePath) return;
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(cache, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

/* ---------- descubrimiento de tickers y divisas + sincronización incremental ---------- */

function collectPortfolioUniverse({ data, degiroRows, ibkrData, config, cache }) {
  const avSymbols = (config && config.alphaVantage && config.alphaVantage.symbols) || {};
  const isinToSym = Object.assign({}, (cache && cache.isinToYahoo) || {});
  const unresolvedIsins = new Map();
  const currencies = new Set();
  const earliestDates = [];

  const registerCur = (c) => {
    const up = String(c || '').trim().toUpperCase();
    if (/^[A-Z]{3}$/.test(up) && up !== 'EUR') currencies.add(up);
  };

  const registerIsin = (isin, symHint, meta) => {
    const cleanIsin = isin ? String(isin).trim().toUpperCase() : '';
    const cfgEntry = cleanIsin && avSymbols[cleanIsin] ? avSymbols[cleanIsin] : null;
    if (cfgEntry && cfgEntry.cur) registerCur(cfgEntry.cur);
    const resolved = toYahooSymbol(symHint || (cfgEntry && cfgEntry.symbol) || '', cleanIsin);
    if (cleanIsin && resolved) {
      isinToSym[cleanIsin] = resolved;
      unresolvedIsins.delete(cleanIsin);
    } else if (cleanIsin && ISIN_RE.test(cleanIsin) && !isinToSym[cleanIsin]) {
      const prev = unresolvedIsins.get(cleanIsin) || {};
      unresolvedIsins.set(cleanIsin, {
        name: prev.name || (meta && meta.name) || '',
        cur: prev.cur || (meta && meta.cur) || '',
      });
    }
    return resolved || (cleanIsin ? isinToSym[cleanIsin] : null) || null;
  };

  // 1. Config alphaVantage
  ((config && config.alphaVantage && config.alphaVantage.autoFx) || []).forEach(registerCur);
  Object.entries(avSymbols).forEach(([isin, cfg]) => {
    registerIsin(isin, cfg && cfg.symbol);
    if (cfg && cfg.cur) registerCur(cfg.cur);
  });

  // 2. data (portfolio.json)
  if (data) {
    Object.keys((data.live_meta && data.live_meta.fx) || {}).forEach(registerCur);
    (data.degiro_open_positions || []).forEach((p) => {
      registerIsin(p.isin, '', { name: p.name, cur: p.live_price_cur || p.last_price_cur });
      registerCur(p.live_price_cur || p.last_price_cur);
      if (p.opened && isIsoDate(p.opened)) earliestDates.push(p.opened);
    });
    (data.degiro_realized || []).forEach((r) => {
      registerIsin(r.isin, '', { name: r.name });
    });
    (data.degiro_cashflow_events || []).forEach(([d]) => {
      if (isIsoDate(d)) earliestDates.push(d);
    });
    if (data.ibkr) {
      (data.ibkr.positions || []).forEach((p) => {
        registerIsin(p.isin, p.sym);
        registerCur(p.cur);
      });
      (data.ibkr.contribution_events || []).forEach(([d]) => {
        if (isIsoDate(d)) earliestDates.push(d);
      });
      if (data.ibkr.period_start && isIsoDate(data.ibkr.period_start)) {
        earliestDates.push(data.ibkr.period_start);
      }
    }
    Object.values(data.extra_brokers || {}).forEach((b) => {
      (b.positions || []).forEach((p) => {
        registerIsin(p.isin || p.symbol, p.symbol || '');
        registerCur(p.live_price_cur || p.last_price_cur);
      });
      (b.realized || []).forEach((r) => registerIsin(r.isin, ''));
      (b.cashflow_events || []).forEach(([d]) => {
        if (isIsoDate(d)) earliestDates.push(d);
      });
    });
  }

  // 3. Libro completo DEGIRO
  if (Array.isArray(degiroRows) && degiroRows.length) {
    const derived = deriveDegiro(degiroRows, data || {});
    (derived.trades || []).forEach((t) => {
      registerIsin(t.isin, '', { name: t.name, cur: t.cur });
      registerCur(t.cur);
      if (isIsoDate(t.date)) earliestDates.push(t.date);
    });
    (derived.cashflows || []).forEach(([d]) => {
      if (isIsoDate(d)) earliestDates.push(d);
    });
  }

  // 4. Extractos IBKR detallados (ibkr-extractos.json)
  if (ibkrData && typeof ibkrData === 'object') {
    const ev = ibkrData.events || {};
    (ev.trades || []).forEach((t) => {
      registerIsin(t.id, t.symbol);
      registerCur(t.cur);
      if (isIsoDate(t.date)) earliestDates.push(t.date);
    });
    (ev.deposits || []).forEach((d) => {
      if (isIsoDate(d.date)) earliestDates.push(d.date);
    });
    (ibkrData.statements || []).forEach((st) => {
      (st.positions || []).forEach((p) => {
        registerIsin(p.isin, p.sym);
        registerCur(p.cur);
      });
    });
  }

  const symbols = Array.from(new Set(Object.values(isinToSym).filter(Boolean))).sort();
  earliestDates.sort();
  const earliest = earliestDates.length ? earliestDates[0] : null;

  return {
    isinToSym,
    unresolvedIsins,
    symbols,
    currencies: Array.from(currencies).sort(),
    earliestDate: earliest,
  };
}

function earliestKey(obj) {
  if (!obj || typeof obj !== 'object') return null;
  let min = null;
  for (const k of Object.keys(obj)) {
    if (!min || k < min) min = k;
  }
  return min;
}

function latestKey(obj) {
  if (!obj || typeof obj !== 'object') return null;
  let max = null;
  for (const k of Object.keys(obj)) {
    if (!max || k > max) max = k;
  }
  return max;
}

/**
 * Sincroniza la caché local (`data/market-history.json`) descargando:
 * - Historial completo en 1 petición por acción nueva (o que necesite fechas anteriores).
 * - Sólo los días delta (`lastDate - 5d` .. `toDate`) en acciones ya cacheadas desactualizadas.
 * - 0 peticiones en acciones ya al día.
 * - 1 petición a Frankfurter para todas las divisas necesarias (completa o delta).
 */
async function syncMarketHistory(opts) {
  opts = opts || {};
  const cachePath = opts.cachePath || null;
  const cache = opts.cache || (cachePath ? loadCache(cachePath) : emptyCache());
  const toDate = isIsoDate(opts.toDate) ? opts.toDate : todayIso();
  const today = isIsoDate(opts.today) ? opts.today : todayIso();
  const force = !!opts.force;
  const delayMs = typeof opts.delayMs === 'number' ? opts.delayMs : 0;

  let ibkrData = opts.ibkrData || null;
  if (!ibkrData && opts.ibkrPath && fs.existsSync(opts.ibkrPath)) {
    try { ibkrData = JSON.parse(fs.readFileSync(opts.ibkrPath, 'utf8')); } catch (_) {}
  }

  const universe = collectPortfolioUniverse({
    data: opts.data,
    degiroRows: opts.degiroRows,
    ibkrData,
    config: opts.config,
    cache,
  });

  Object.assign(cache.isinToYahoo, universe.isinToSym);

  // Resolver automáticamente ISINs históricos/abiertos que no tengan ticker en config ni en caché
  const pickSearchHit = (hits, targetCur) => {
    if (!Array.isArray(hits) || !hits.length) return null;
    const cur = targetCur ? String(targetCur).trim().toUpperCase() : '';
    const eq = hits.filter((h) => !h.type || /^(equity|etf|mutualfund)$/i.test(h.type));
    const pool = eq.length ? eq : hits;
    if (cur) {
      const exact = pool.find((h) => h.currency && h.currency.toUpperCase() === cur);
      if (exact) return exact;
    }
    return pool[0];
  };

  if (universe.unresolvedIsins && universe.unresolvedIsins.size) {
    const symbolSet = new Set(universe.symbols);
    for (const [isin, meta] of universe.unresolvedIsins.entries()) {
      try {
        let hits = await searchSymbol(isin, { fetchFn: opts.fetchFn });
        if (!hits.length && meta && meta.name) {
          hits = await searchSymbol(meta.name, { fetchFn: opts.fetchFn });
        }
        const best = pickSearchHit(hits, meta && meta.cur);
        if (best && best.symbol) {
          cache.isinToYahoo[isin] = best.symbol;
          symbolSet.add(best.symbol);
        }
      } catch (_) { /* continuar con el resto */ }
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    }
    universe.symbols = Array.from(symbolSet).sort();
  }

  const defaultFrom = universe.earliestDate ? addDays(universe.earliestDate, -7) : '2023-11-01';
  const fromDate = isIsoDate(opts.fromDate) ? opts.fromDate : defaultFrom;

  const fetchedSymbols = [];
  const skippedSymbols = [];
  const syncModes = {};
  const errors = [];
  const extraCurrencies = new Set(universe.currencies);

  for (let i = 0; i < universe.symbols.length; i++) {
    const sym = universe.symbols[i];
    const existing = cache.symbols[sym];
    const existingFirst = existing && existing.closes ? earliestKey(existing.closes) : null;
    const existingLast = (existing && existing.lastDate) || (existing && existing.closes ? latestKey(existing.closes) : null);

    // ¿Ya está al día?
    const coversStart = !!(
      existingFirst && (
        existingFirst <= addDays(fromDate, 14) ||
        (existing.requestedFrom && existing.requestedFrom <= fromDate)
      )
    );
    const upToDateExact = !!(existingLast && existingLast >= toDate);
    const syncedTodayRecent = !!(
      existing && existing.updatedAt && existing.updatedAt.slice(0, 10) >= today &&
      existingLast && existingLast >= addDays(toDate, -4)
    );

    if (!force && coversStart && (upToDateExact || syncedTodayRecent)) {
      skippedSymbols.push(sym);
      if (existing.currency && existing.currency !== 'EUR') extraCurrencies.add(existing.currency);
      continue;
    }

    const isDelta = !force && coversStart && !!existingLast;
    const reqFrom = isDelta ? addDays(existingLast, -5) : fromDate;

    try {
      const res = await fetchDailyHistory(sym, {
        fromDate: reqFrom,
        toDate,
        fetchFn: opts.fetchFn,
        timeoutMs: opts.timeoutMs,
      });
      const mergedCloses = Object.assign({}, existing && existing.closes ? existing.closes : {}, res.closes || {});
      const mergedSplits = Object.assign({}, existing && existing.splits ? existing.splits : {}, res.splits || {});
      const mergedLast = latestKey(mergedCloses) || res.lastDate || existingLast;
      const prevReqFrom = existing && existing.requestedFrom;
      const nextReqFrom = prevReqFrom && prevReqFrom < reqFrom ? prevReqFrom : (isDelta ? (prevReqFrom || fromDate) : fromDate);

      cache.symbols[sym] = {
        currency: res.currency || (existing && existing.currency) || 'USD',
        requestedFrom: nextReqFrom,
        lastDate: mergedLast,
        closes: mergedCloses,
        splits: mergedSplits,
        updatedAt: new Date().toISOString(),
      };
      if (cache.symbols[sym].currency !== 'EUR') {
        extraCurrencies.add(cache.symbols[sym].currency);
      }
      fetchedSymbols.push(sym);
      syncModes[sym] = isDelta ? 'delta' : 'full';
    } catch (err) {
      // Si el ticker proviene de un bróker (ej. IBKR) y Yahoo no lo reconoce, intentar resolverlo por su ISIN
      const linkedIsins = Object.entries(cache.isinToYahoo).filter(([, s]) => s === sym).map(([k]) => k).filter((k) => ISIN_RE.test(k));
      let recovered = false;
      for (const isin of linkedIsins) {
        try {
          const hits = await searchSymbol(isin, { fetchFn: opts.fetchFn });
          const best = pickSearchHit(hits, '');
          if (best && best.symbol && best.symbol !== sym) {
            const altSym = best.symbol;
            const res = await fetchDailyHistory(altSym, {
              fromDate: reqFrom,
              toDate,
              fetchFn: opts.fetchFn,
              timeoutMs: opts.timeoutMs,
            });
            cache.isinToYahoo[isin] = altSym;
            const prevAlt = cache.symbols[altSym];
            const mergedCloses = Object.assign({}, prevAlt && prevAlt.closes ? prevAlt.closes : {}, res.closes || {});
            const mergedSplits = Object.assign({}, prevAlt && prevAlt.splits ? prevAlt.splits : {}, res.splits || {});
            cache.symbols[altSym] = {
              currency: res.currency || (prevAlt && prevAlt.currency) || 'USD',
              requestedFrom: fromDate,
              lastDate: latestKey(mergedCloses) || res.lastDate,
              closes: mergedCloses,
              splits: mergedSplits,
              updatedAt: new Date().toISOString(),
            };
            if (cache.symbols[altSym].currency !== 'EUR') extraCurrencies.add(cache.symbols[altSym].currency);
            fetchedSymbols.push(altSym);
            syncModes[altSym] = 'full';
            recovered = true;
          }
        } catch (_) { /* seguir con error original */ }
      }
      if (!recovered) errors.push({ symbol: sym, message: err.message });
    }

    if (delayMs > 0 && i < universe.symbols.length - 1) {
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }

  // Sincronización de divisas (Frankfurter BCE + fallback Yahoo)
  const neededCurs = Array.from(extraCurrencies).filter((c) => c !== 'EUR').sort();
  let fxFetched = false;
  const fullFxCurs = [];
  const deltaFxCurs = [];

  for (const cur of neededCurs) {
    const series = cache.fx[cur];
    const first = earliestKey(series);
    const last = latestKey(series);
    const coversStart = !!(first && first <= addDays(fromDate, 14));
    const upToDateExact = !!(last && last >= toDate);
    const syncedTodayRecent = !!(
      cache.updated_at && cache.updated_at.slice(0, 10) >= today &&
      last && last >= addDays(toDate, -4)
    );

    if (!force && coversStart && (upToDateExact || syncedTodayRecent)) continue;
    if (!force && coversStart && last) deltaFxCurs.push({ cur, last });
    else fullFxCurs.push(cur);
  }

  if (fullFxCurs.length) {
    try {
      const res = await fetchFrankfurterFx(fullFxCurs, {
        fromDate,
        toDate,
        fetchFn: opts.fetchFn,
        timeoutMs: opts.timeoutMs,
      });
      for (const [cur, map] of Object.entries(res.ratesByCur)) {
        cache.fx[cur] = Object.assign({}, cache.fx[cur] || {}, map);
      }
      if (res.lastDate && (!cache.fxLastDate || res.lastDate > cache.fxLastDate)) {
        cache.fxLastDate = res.lastDate;
      }
      fxFetched = true;
    } catch (err) {
      errors.push({ symbol: 'FX:' + fullFxCurs.join(','), message: err.message });
    }
  }

  if (deltaFxCurs.length) {
    const oldestLast = deltaFxCurs.map((x) => x.last).sort()[0];
    const deltaFrom = addDays(oldestLast, -5);
    const curList = deltaFxCurs.map((x) => x.cur);
    try {
      const res = await fetchFrankfurterFx(curList, {
        fromDate: deltaFrom,
        toDate,
        fetchFn: opts.fetchFn,
        timeoutMs: opts.timeoutMs,
      });
      for (const [cur, map] of Object.entries(res.ratesByCur)) {
        cache.fx[cur] = Object.assign({}, cache.fx[cur] || {}, map);
      }
      if (res.lastDate && (!cache.fxLastDate || res.lastDate > cache.fxLastDate)) {
        cache.fxLastDate = res.lastDate;
      }
      fxFetched = true;
    } catch (err) {
      errors.push({ symbol: 'FX:' + curList.join(','), message: err.message });
    }
  }

  cache.updated_at = new Date().toISOString();
  if (cachePath) saveCache(cachePath, cache);

  return {
    cache,
    fetchedSymbols,
    skippedSymbols,
    syncModes,
    fxFetched,
    fxCurrencies: neededCurs,
    errors,
  };
}

/* ---------- reconstrucción diaria de la cartera y TTWROR real ---------- */

function parseSplitRatio(desc) {
  const s = String(desc || '');
  // Ej: "Desdoblamiento 2 para 1", "Split 2 for 1", "2:1 Split"
  let m = /(?:desdoblamiento|split)\s+(\d+(?:[.,]\d+)?)\s+(?:para|for|to|:)\s+(\d+(?:[.,]\d+)?)/i.exec(s);
  if (!m) m = /(\d+(?:[.,]\d+)?)\s*(?:para|for|:)\s*(\d+(?:[.,]\d+)?)\s*(?:desdoblamiento|split)/i.exec(s);
  if (!m) return null;
  const num = parseFloat(m[1].replace(',', '.'));
  const den = parseFloat(m[2].replace(',', '.'));
  if (!isFinite(num) || !isFinite(den) || num <= 0 || den <= 0) return null;
  return num / den;
}

function parseActionIsin(desc) {
  const m = /\(([A-Z]{2}[A-Z0-9]{9}[0-9])\)/.exec(String(desc || ''));
  return m ? m[1] : null;
}

/** Construye índice ordenado [[iso, val]] para búsqueda O(log n) con forward-fill. */
function buildSortedSeries(map) {
  if (!map || typeof map !== 'object') return [];
  return Object.entries(map)
    .filter(([d, v]) => isIsoDate(d) && typeof v === 'number' && isFinite(v) && v > 0)
    .sort((a, b) => a[0].localeCompare(b[0]));
}

/** Último valor con fecha <= iso (forward-fill en festivos/fines de semana), o null. */
function lookupAtOrBefore(sortedArr, iso) {
  if (!sortedArr || !sortedArr.length || sortedArr[0][0] > iso) return null;
  let lo = 0;
  let hi = sortedArr.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (sortedArr[mid][0] <= iso) lo = mid;
    else hi = mid - 1;
  }
  return sortedArr[lo][1];
}

/**
 * Calcula TTWROR real encadenado diariamente sobre una serie `daily` (`[{ date, value }]`)
 * y los flujos externos `flows` (`[{ date, amount }]`, `amount > 0` aportación, `< 0` retirada).
 *
 * Convención de flujos en el mismo día `k`:
 *  - Aportaciones (`F_k > 0`) entran al inicio del día: `r_k = (V_k - V_{k-1} - F_k) / (V_{k-1} + F_k)`.
 *  - Retiradas (`F_k < 0`) salen al cierre del día: `r_k = (V_k - F_k - V_{k-1}) / V_{k-1}`.
 *  - Sin flujos (`F_k = 0`): `r_k = (V_k - V_{k-1}) / V_{k-1}`.
 * En mercado plano (`V_k = V_{k-1} + F_k`), `r_k = 0` exacto en todos los casos.
 */
function computeTrueTtwror(daily, flows) {
  const pts = (daily || [])
    .filter((p) => p && isIsoDate(p.date) && typeof p.value === 'number' && isFinite(p.value))
    .slice()
    .sort((a, b) => a.date.localeCompare(b.date));

  const firstPosIdx = pts.findIndex((p) => p.value > 0);
  if (firstPosIdx < 0 || pts.length - firstPosIdx < 2) {
    return { pct: null, ann_pct: null, startDate: null, endDate: null, days: 0, subperiods: 0 };
  }

  const flowByDate = new Map();
  (flows || []).forEach((f) => {
    if (!f || !isIsoDate(f.date) || typeof f.amount !== 'number' || !isFinite(f.amount)) return;
    flowByDate.set(f.date, (flowByDate.get(f.date) || 0) + f.amount);
  });

  let factor = 1;
  let subperiods = 0;
  let startDate = null;
  let endDate = null;
  let prev = pts[firstPosIdx];

  for (let k = firstPosIdx + 1; k < pts.length; k++) {
    const cur = pts[k];
    if (cur.date === prev.date) { prev = cur; continue; }

    // Acumular flujos en (prev.date, cur.date]
    let netFlow = 0;
    if (cur.date === addDays(prev.date, 1)) {
      netFlow = flowByDate.get(cur.date) || 0;
    } else {
      for (const [fDate, amt] of flowByDate.entries()) {
        if (fDate > prev.date && fDate <= cur.date) netFlow += amt;
      }
    }

    if (prev.value <= 0) {
      if (cur.value > 0) prev = cur;
      continue;
    }

    const base = netFlow > 0 ? prev.value + netFlow : prev.value;
    if (base <= 0) {
      if (cur.value > 0) prev = cur;
      continue;
    }

    const r = (cur.value - prev.value - netFlow) / base;
    if (!isFinite(r)) { prev = cur; continue; }

    factor *= Math.max(0, 1 + r);
    if (!startDate) startDate = prev.date;
    endDate = cur.date;
    subperiods++;
    prev = cur;
  }

  if (!subperiods || !startDate || !endDate) {
    return { pct: null, ann_pct: null, startDate: null, endDate: null, days: 0, subperiods: 0 };
  }

  const cumReturn = factor - 1;
  const days = Math.round((isoToMs(endDate) - isoToMs(startDate)) / DAY_MS);
  return {
    pct: round2(cumReturn * 100),
    ann_pct: annualizeReturnPct(cumReturn, days),
    startDate,
    endDate,
    days,
    subperiods,
  };
}

/**
 * Reconstruye la serie diaria histórica de la cartera (`daily`), calcula
 * `ttwrorTotal` y `ttwrorYtd` estrictamente desde el 1 de enero (`YYYY-01-01`).
 */
function reconstructPortfolioHistory(data, degiroRows, cache, config, opts) {
  opts = opts || {};
  const safeCache = cache || emptyCache();
  const avSymbols = (config && config.alphaVantage && config.alphaVantage.symbols) || {};
  const liveFx = (data && data.live_meta && data.live_meta.fx) || {};

  let ibkrData = opts.ibkrData || null;
  if (!ibkrData && opts.ibkrPath && fs.existsSync(opts.ibkrPath)) {
    try { ibkrData = JSON.parse(fs.readFileSync(opts.ibkrPath, 'utf8')); } catch (_) {}
  }

  // Pre-indexar series de precios y FX desde la caché
  const symSeries = new Map(); // yahooSym -> { currency, closesArr, splitsArr }
  for (const [sym, entry] of Object.entries(safeCache.symbols || {})) {
    if (!entry || !entry.closes) continue;
    const closesArr = buildSortedSeries(entry.closes);
    const splitsArr = Object.entries(entry.splits || {})
      .filter(([d, r]) => isIsoDate(d) && typeof r === 'number' && isFinite(r) && r > 0)
      .sort((a, b) => a[0].localeCompare(b[0]));
    symSeries.set(sym, {
      currency: String(entry.currency || 'USD').toUpperCase(),
      closesArr,
      splitsArr,
    });
  }

  const fxSeries = new Map(); // cur -> [[iso, rate]]
  for (const [cur, map] of Object.entries(safeCache.fx || {})) {
    fxSeries.set(String(cur).toUpperCase(), buildSortedSeries(map));
  }

  function fxAt(cur, iso) {
    const up = String(cur || 'EUR').toUpperCase();
    if (up === 'EUR') return 1;
    const arr = fxSeries.get(up);
    const rate = lookupAtOrBefore(arr, iso);
    if (rate > 0) return rate;
    if (liveFx[up] > 0) return liveFx[up];
    return null;
  }

  function resolveIsinToYahoo(isin, symHint) {
    const clean = String(isin || '').trim().toUpperCase();
    if (safeCache.isinToYahoo && safeCache.isinToYahoo[clean]) return safeCache.isinToYahoo[clean];
    const cfgSym = avSymbols[clean] && avSymbols[clean].symbol;
    return toYahooSymbol(symHint || cfgSym || '', clean);
  }

  // --- 1. Recolectar eventos diarios de DEGIRO ---
  const degiroTradesByDate = new Map();
  const degiroCashByDate = new Map(); // iso -> último saldo EUR del libro ese día
  let hasDegiroBalanceRows = false;
  const degiroFallbackCashDelta = new Map();

  if (Array.isArray(degiroRows) && degiroRows.length) {
    const derived = deriveDegiro(degiroRows, data || {});
    (derived.trades || []).forEach((t) => {
      if (!degiroTradesByDate.has(t.date)) degiroTradesByDate.set(t.date, []);
      degiroTradesByDate.get(t.date).push(t);
    });
    // Recorrer libro en orden cronológico para capturar el saldo EUR al cierre de cada fecha
    const chrono = degiroRows.slice().reverse();
    chrono.forEach((r) => {
      const iso = dmyToIso(r[C.date]);
      if (!iso) return;
      if (r[C.balCur] === 'EUR' && r[C.balance] !== '') {
        const bal = esNum(r[C.balance]);
        if (bal != null) {
          degiroCashByDate.set(iso, bal);
          hasDegiroBalanceRows = true;
        }
      }
    });
    if (!hasDegiroBalanceRows) {
      // Fallback si el CSV sintético no trae columna de saldo
      (derived.cashflows || []).forEach(([d, amt]) => {
        degiroFallbackCashDelta.set(d, (degiroFallbackCashDelta.get(d) || 0) - amt);
      });
      (derived.trades || []).forEach((t) => {
        const delta = t.side === 'compra' ? -(t.eur + t.fee) : (t.eur - t.fee);
        degiroFallbackCashDelta.set(t.date, (degiroFallbackCashDelta.get(t.date) || 0) + delta);
      });
    }
  }

  // --- 2. Recolectar eventos diarios de IBKR ---
  const ibkrTradesByDate = new Map();
  const ibkrCashDeltaByDate = new Map();
  const ibkrSplitsByDate = new Map();
  const addIbkrCash = (d, amt) => {
    if (!isIsoDate(d) || !isFinite(amt)) return;
    ibkrCashDeltaByDate.set(d, (ibkrCashDeltaByDate.get(d) || 0) + amt);
  };

  if (ibkrData && ibkrData.events) {
    const ev = ibkrData.events;
    (ev.deposits || []).forEach((dep) => {
      const eur = typeof dep.eur === 'number' ? dep.eur : dep.amount;
      addIbkrCash(dep.date, eur || 0);
    });
    (ev.dividends || []).forEach((div) => {
      const eur = typeof div.eur === 'number' ? div.eur : (div.amount / (fxAt(div.cur, div.date) || 1));
      addIbkrCash(div.date, eur || 0);
    });
    (ev.withholding || []).forEach((wh) => {
      const eur = typeof wh.eur === 'number' ? wh.eur : (wh.amount / (fxAt(wh.cur, wh.date) || 1));
      addIbkrCash(wh.date, eur || 0);
    });
    (ev.fees || []).forEach((f) => {
      const eur = typeof f.eur === 'number' ? f.eur : (f.amount / (fxAt(f.cur, f.date) || 1));
      addIbkrCash(f.date, eur || 0);
    });
    (ev.fxFees || []).forEach((f) => {
      addIbkrCash(f.date, f.fee_eur || 0);
    });
    (ev.trades || []).forEach((t) => {
      if (!isIsoDate(t.date)) return;
      if (!ibkrTradesByDate.has(t.date)) ibkrTradesByDate.set(t.date, []);
      ibkrTradesByDate.get(t.date).push(t);
    });
    (ev.actions || []).forEach((a) => {
      if (!isIsoDate(a.date)) return;
      const ratio = parseSplitRatio(a.desc);
      const isin = parseActionIsin(a.desc);
      if (ratio && isin) {
        if (!ibkrSplitsByDate.has(a.date)) ibkrSplitsByDate.set(a.date, []);
        ibkrSplitsByDate.get(a.date).push({ isin, ratio });
      }
    });
  } else if (data && data.ibkr && Array.isArray(data.ibkr.contribution_events)) {
    // Fallback sin ibkr-extractos.json: contabilizar al menos las aportaciones en efectivo
    data.ibkr.contribution_events.forEach(([d, amt]) => addIbkrCash(d, amt));
  }

  // --- 3. Flujos externos consolidados ---
  const flows = contributionFlows(data || {});
  const flowsByDate = new Map();
  flows.forEach((f) => {
    flowsByDate.set(f.date, (flowsByDate.get(f.date) || 0) + f.amount);
  });

  // Extra brokers (si existen)
  const extraCashDeltaByDate = new Map();
  Object.values((data && data.extra_brokers) || {}).forEach((b) => {
    (b.cashflow_events || []).forEach(([d, amt]) => {
      if (isIsoDate(d)) extraCashDeltaByDate.set(d, (extraCashDeltaByDate.get(d) || 0) - amt);
    });
  });

  // Determinar rango de fechas [startDate .. valuationDate]
  const allEventDates = [];
  flows.forEach((f) => allEventDates.push(f.date));
  degiroTradesByDate.forEach((_, d) => allEventDates.push(d));
  degiroCashByDate.forEach((_, d) => allEventDates.push(d));
  ibkrTradesByDate.forEach((_, d) => allEventDates.push(d));
  ibkrCashDeltaByDate.forEach((_, d) => allEventDates.push(d));
  allEventDates.sort();

  const valuationDate = isIsoDate(opts.toDate)
    ? opts.toDate
    : (portfolioValuationDate(data || {}) || (allEventDates.length ? allEventDates[allEventDates.length - 1] : todayIso()));

  if (!allEventDates.length) {
    return {
      daily: [],
      ttwrorTotal: null,
      ttwrorTotalAnn: null,
      ttwrorYtd: null,
      ttwrorYtdAnn: null,
      startDate: null,
      valuationDate,
      ytdStartDate: null,
      ytdStartValue: null,
      coverage: { full: [], partial: [], fallback: [], jan1Covered: false },
    };
  }

  const firstEventDate = allEventDates[0];
  const endDate = valuationDate >= firstEventDate ? valuationDate : allEventDates[allEventDates.length - 1];

  // --- 4. Simulación cronológica día a día ---
  const holdings = new Map(); // key `${account}:${isin}` -> { account, isin, symHint, qty, lastPrice, lastCur }
  let degiroCash = 0;
  let ibkrCash = 0;
  let extraCash = 0;
  let cumContributions = 0;

  const isinMarketDays = new Map();   // isin -> count of days valued with Yahoo close
  const isinFallbackDays = new Map(); // isin -> count of days valued with trade-price fallback
  const daily = [];

  const year = endDate.slice(0, 4);
  const jan1 = `${year}-01-01`;
  let jan1HoldingsCount = 0;
  let jan1MarketCoveredCount = 0;

  const totalDays = Math.round((isoToMs(endDate) - isoToMs(firstEventDate)) / DAY_MS);

  for (let offset = 0; offset <= totalDays; offset++) {
    const d = addDays(firstEventDate, offset);

    // Flujos externos acumulados
    if (flowsByDate.has(d)) {
      cumContributions += flowsByDate.get(d);
    }

    // DEGIRO: operaciones y saldo
    if (degiroTradesByDate.has(d)) {
      for (const t of degiroTradesByDate.get(d)) {
        const key = `DEGIRO:${t.isin}`;
        let h = holdings.get(key);
        if (!h) {
          h = { account: 'DEGIRO', isin: t.isin, symHint: '', qty: 0, lastPrice: t.price, lastCur: t.cur };
          holdings.set(key, h);
        }
        h.qty = round4(h.qty + (t.side === 'compra' ? t.qty : -t.qty));
        h.lastPrice = t.price;
        h.lastCur = t.cur;
        if (Math.abs(h.qty) < 1e-6) holdings.delete(key);
      }
    }
    if (hasDegiroBalanceRows) {
      if (degiroCashByDate.has(d)) degiroCash = degiroCashByDate.get(d);
    } else if (degiroFallbackCashDelta.has(d)) {
      degiroCash += degiroFallbackCashDelta.get(d);
    }

    // IBKR: splits, operaciones y efectivo
    if (ibkrSplitsByDate.has(d)) {
      for (const sp of ibkrSplitsByDate.get(d)) {
        const key = `IBKR:${sp.isin}`;
        const h = holdings.get(key);
        if (h) {
          h.qty = round4(h.qty * sp.ratio);
          if (h.lastPrice > 0) h.lastPrice = round4(h.lastPrice / sp.ratio);
        }
      }
    }
    if (ibkrTradesByDate.has(d)) {
      for (const t of ibkrTradesByDate.get(d)) {
        const key = `IBKR:${t.id}`;
        let h = holdings.get(key);
        if (!h) {
          h = { account: 'IBKR', isin: t.id, symHint: t.symbol || '', qty: 0, lastPrice: t.price, lastCur: t.cur };
          holdings.set(key, h);
        }
        h.qty = round4(h.qty + t.qty);
        h.lastPrice = t.price;
        h.lastCur = t.cur;
        if (Math.abs(h.qty) < 1e-6) holdings.delete(key);

        const rate = fxAt(t.cur, d) || 1;
        const proceedsEur = (t.proceeds || 0) / rate;
        const feeEur = typeof t.fee_eur === 'number' ? t.fee_eur : ((t.fee || 0) / rate);
        ibkrCash += proceedsEur + feeEur;
      }
    }
    if (ibkrCashDeltaByDate.has(d)) {
      ibkrCash += ibkrCashDeltaByDate.get(d);
    }
    if (extraCashDeltaByDate.has(d)) {
      extraCash += extraCashDeltaByDate.get(d);
    }

    // Valorar posiciones abiertas en fecha d
    let stocksEur = 0;
    let dayHoldings = 0;
    let dayCovered = 0;

    for (const h of holdings.values()) {
      if (!(h.qty > 1e-6)) continue;
      dayHoldings++;
      const ySym = resolveIsinToYahoo(h.isin, h.symHint);
      const series = ySym ? symSeries.get(ySym) : null;
      const adjClose = series ? lookupAtOrBefore(series.closesArr, d) : null;

      let posEur = null;
      if (adjClose != null) {
        // Deshacer splits posteriores a `d` (los cierres de Yahoo vienen ajustados por splits)
        let splitFactor = 1;
        for (let si = 0; si < series.splitsArr.length; si++) {
          if (series.splitsArr[si][0] > d) splitFactor *= series.splitsArr[si][1];
        }
        const rawClose = adjClose * splitFactor;
        const rate = fxAt(series.currency, d);
        if (rate > 0) {
          posEur = h.qty * rawClose / rate;
          dayCovered++;
          isinMarketDays.set(h.isin, (isinMarketDays.get(h.isin) || 0) + 1);
        }
      }

      if (posEur == null) {
        // Fallback al último precio conocido de operación
        const rate = fxAt(h.lastCur, d) || 1;
        posEur = h.qty * (h.lastPrice || 0) / rate;
        isinFallbackDays.set(h.isin, (isinFallbackDays.get(h.isin) || 0) + 1);
      }

      stocksEur += posEur;
    }

    if (d === jan1) {
      jan1HoldingsCount = dayHoldings;
      jan1MarketCoveredCount = dayCovered;
    }

    const totalValue = round2(stocksEur + degiroCash + ibkrCash + extraCash);
    daily.push({
      date: d,
      value: totalValue,
      contributions: round2(cumContributions),
    });
  }

  // --- 5. Cobertura por ISIN ---
  const allIsins = new Set([...isinMarketDays.keys(), ...isinFallbackDays.keys()]);
  const full = [];
  const partial = [];
  const fallback = [];
  for (const isin of Array.from(allIsins).sort()) {
    const mDays = isinMarketDays.get(isin) || 0;
    const fDays = isinFallbackDays.get(isin) || 0;
    if (mDays > 0 && fDays === 0) full.push(isin);
    else if (mDays > 0 && fDays > 0) partial.push(isin);
    else fallback.push(isin);
  }

  // --- 6. TTWROR Total y TTWROR YTD estricto desde YYYY-01-01 ---
  const totalRes = computeTrueTtwror(daily, flows);

  const firstActivePoint = daily.find((p) => p.value > 0);
  const firstActiveDate = firstActivePoint ? firstActivePoint.date : null;
  const existedBeforeJan1 = !!(firstActiveDate && firstActiveDate < jan1);

  let ytdRes = { pct: null, ann_pct: null, startDate: null, endDate: null, days: 0, subperiods: 0 };
  let ytdStartDate = null;
  let ytdStartValue = null;
  let jan1Covered = false;

  if (existedBeforeJan1) {
    // Regla estricta: si la cartera existía antes del 1 de enero, se exige valoración reconstruida
    // en YYYY-01-01 (con último cierre bursátil <= YYYY-01-01). Si no hay precios de mercado en esa fecha,
    // devolver null para no mostrar un YTD parcial engañoso.
    const jan1Pt = daily.find((p) => p.date === jan1);
    const hasJan1MarketCoverage = jan1HoldingsCount === 0 || jan1MarketCoveredCount > 0;
    if (jan1Pt && jan1Pt.value > 0 && hasJan1MarketCoverage) {
      jan1Covered = true;
      ytdStartDate = jan1Pt.date;
      ytdStartValue = jan1Pt.value;
      const ytdDaily = daily.filter((p) => p.date >= jan1);
      ytdRes = computeTrueTtwror(ytdDaily, flows);
    }
  } else if (firstActivePoint && firstActivePoint.date >= jan1) {
    // Cartera iniciada este mismo año: el YTD coincide con el total desde el inicio
    jan1Covered = true;
    ytdStartDate = firstActivePoint.date;
    ytdStartValue = firstActivePoint.value;
    ytdRes = totalRes;
  }

  return {
    daily,
    ttwrorTotal: totalRes.pct,
    ttwrorTotalAnn: totalRes.ann_pct,
    ttwrorYtd: ytdRes.pct,
    ttwrorYtdAnn: ytdRes.ann_pct,
    startDate: totalRes.startDate,
    valuationDate: endDate,
    ytdStartDate,
    ytdStartValue,
    coverage: {
      full,
      partial,
      fallback,
      jan1Covered,
    },
  };
}

module.exports = {
  ISIN_TO_YAHOO,
  SYMBOL_OVERRIDES,
  SUFFIX_MAP,
  toYahooSymbol,
  fetchDailyHistory,
  quote,
  searchSymbol,
  fetchFrankfurterFx,
  emptyCache,
  loadCache,
  saveCache,
  syncMarketHistory,
  computeTrueTtwror,
  reconstructPortfolioHistory,
};
