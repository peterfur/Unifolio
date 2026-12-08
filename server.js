#!/usr/bin/env node
'use strict';
/*
 * Panorama de Cartera — servidor local.
 *
 *   node server.js            arranca en http://localhost:8765
 *   node server.js --open     arranca y abre el navegador
 *
 * No tiene dependencias: solo Node.js 18 o superior. Escucha únicamente en
 * 127.0.0.1, así que nada de esto es visible desde fuera de tu ordenador.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const { UserError, todayIso, dateLabels, FEE_CATEGORIES, computePortfolioMetrics } = require('./lib/calc');
const { applyMovement, applyPrices, TYPES, fmtEur } = require('./lib/movements');
const { runChecks, summarize } = require('./lib/checks');
const { createStore } = require('./lib/store');
const { createClient, QuoteError, cleanSearchQuery, pickBestSymbolMatch } = require('./lib/alphavantage');
const degiro = require('./lib/degiro');
const ibkr = require('./lib/ibkr');
const brokers = require('./lib/brokers');
const { rebuild } = require('./lib/rebuild');
const report = require('./lib/report');
const benchmark = require('./lib/benchmark');
const yfinance = require('./lib/yfinance');
const irpf = require('./lib/irpf');
const { emptyPortfolio, brokersIn } = require('./lib/empty');

// Lo que se anota de cada movimiento en el historial (tal como se escribió en el formulario).
const JOURNAL_FIELDS = ['tipo', 'fecha', 'isin', 'nombre', 'cantidad', 'precio', 'divisa', 'importe_eur', 'comision_eur', 'fecha_apertura',
  'bruto_nativo', 'bruto_eur', 'retencion_eur', 'importe', 'categoria', 'sentido', 'av_symbol', 'av_cur'];

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.woff2': 'font/woff2', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8',
};

function createApp(root, options) {
  options = options || {};
  const store = createStore(root);
  // Instalación nueva: se empieza con una cartera vacía, lista para importar extractos.
  if (!fs.existsSync(store.dataFile)) {
    fs.mkdirSync(path.dirname(store.dataFile), { recursive: true });
    fs.writeFileSync(store.dataFile, JSON.stringify(emptyPortfolio(), null, 2) + '\n', 'utf8');
  }
  const publicDir = path.join(root, 'public');
  const marketHistoryPath = options.marketHistoryPath || path.join(root, 'data', 'market-history.json');
  const yfClient = options.yfinanceClient !== undefined ? options.yfinanceClient : yfinance;
  const env = () => store.loadEnv();
  const apiKey = () => (env().ALPHAVANTAGE_API_KEY || '').trim();
  const useYahooPrimary = () => !!(yfClient && (options.yfinanceClient !== undefined || !env().ALPHAVANTAGE_BASE_URL));

  function mapToSortedPoints(obj) {
    return Object.entries(obj || {})
      .filter(([d, v]) => typeof d === 'string' && typeof v === 'number' && isFinite(v) && v > 0)
      .sort((a, b) => a[0].localeCompare(b[0]));
  }
  function downsampleWeekly(points) {
    const byWeek = new Map();
    for (const pt of points || []) {
      const t = Date.parse(pt[0] + 'T00:00:00Z');
      if (!isFinite(t)) continue;
      // Semana ISO lunes..domingo (epoch 1970-01-01 fue jueves -> +3 días alinea lunes)
      const wk = Math.floor((t + 3 * 86400000) / (7 * 86400000));
      byWeek.set(wk, pt);
    }
    return Array.from(byWeek.values()).sort((a, b) => a[0].localeCompare(b[0]));
  }
  let av = null, avSignature = '';
  function client() {
    const cfg = store.loadConfig();
    const sig = `${env().ALPHAVANTAGE_BASE_URL || ''}|${cfg.alphaVantage.cacheMinutes}`;
    if (!av || sig !== avSignature) {
      av = createClient({ getKey: apiKey, baseUrl: env().ALPHAVANTAGE_BASE_URL, cacheMinutes: cfg.alphaVantage.cacheMinutes });
      avSignature = sig;
    }
    return av;
  }

  function loadMarketHistoryState(data, cfg, degiroRows, ibkrLedger) {
    if (!marketHistoryPath || !fs.existsSync(marketHistoryPath)) {
      return { cache: null, recon: null, summary: null };
    }
    try {
      const loader = (yfClient && yfClient.loadCache) || yfinance.loadCache;
      const reconstructor = (yfClient && yfClient.reconstructPortfolioHistory) || yfinance.reconstructPortfolioHistory;
      const cache = loader(marketHistoryPath);
      const symCount = Object.keys((cache && cache.symbols) || {}).length;
      const fxCount = Object.keys((cache && cache.fx) || {}).length;
      if (!symCount) {
        return {
          cache,
          recon: null,
          summary: {
            updatedAt: cache.updated_at || null,
            symbols: 0,
            fx: fxCount,
            fxLastDate: cache.fxLastDate || null,
            ttwrorTotal: null,
            ttwrorYtd: null,
            ytdStartDate: null,
            ytdStartValue: null,
            coverage: null,
          },
        };
      }
      const recon = reconstructor(data, degiroRows, cache, cfg, { ibkrData: ibkrLedger });
      return {
        cache,
        recon,
        summary: {
          updatedAt: cache.updated_at || null,
          symbols: symCount,
          fx: fxCount,
          fxLastDate: cache.fxLastDate || null,
          ttwrorTotal: recon.ttwrorTotal,
          ttwrorYtd: recon.ttwrorYtd,
          ytdStartDate: recon.ytdStartDate,
          ytdStartValue: recon.ytdStartValue,
          coverage: recon.coverage,
        },
      };
    } catch (e) {
      return { cache: null, recon: null, summary: { error: e.message } };
    }
  }

  // Una sola escritura a la vez: dos guardados simultáneos no pueden pisarse.
  let queue = Promise.resolve();
  function exclusive(fn) {
    const run = queue.then(fn, fn);
    queue = run.catch(() => {});
    return run;
  }

  function send(res, status, body, headers) {
    const isJson = typeof body !== 'string' && !Buffer.isBuffer(body);
    const payload = isJson ? JSON.stringify(body) : body;
    res.writeHead(status, Object.assign({
      'Content-Type': isJson ? MIME['.json'] : 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    }, headers || {}));
    res.end(payload);
  }

  function readBody(req, maxBytes) {
    return new Promise((resolve, reject) => {
      let size = 0; const chunks = [];
      req.on('data', (c) => {
        size += c.length;
        if (size > (maxBytes || 1024 * 1024)) { reject(new UserError('Petición demasiado grande.')); req.destroy(); return; }
        chunks.push(c);
      });
      req.on('end', () => {
        try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); }
        catch (e) { reject(new UserError('El cuerpo de la petición no es JSON válido.')); }
      });
      req.on('error', reject);
    });
  }

  function applyReconstructedTtwror(data, bench, recon) {
    if (!recon) return;
    const reconDays = (recon.startDate && recon.valuationDate)
      ? Math.round((new Date(recon.valuationDate + 'T00:00:00Z') - new Date(recon.startDate + 'T00:00:00Z')) / 86400000)
      : 0;
    const ytdDays = (recon.ytdStartDate && recon.valuationDate)
      ? Math.round((new Date(recon.valuationDate + 'T00:00:00Z') - new Date(recon.ytdStartDate + 'T00:00:00Z')) / 86400000)
      : 0;
    const m = data && data.combined && data.combined.metrics;
    if (m) {
      if (recon.ttwrorTotal != null) {
        m.ttwror_total_pct = recon.ttwrorTotal;
        m.ttwror_total_ann_pct = recon.ttwrorTotalAnn;
        m.ttwror_total_start_iso = recon.startDate;
        m.ttwror_total_days = reconDays;
      }
      if (recon.ttwrorYtd != null) {
        m.ttwror_ytd_pct = recon.ttwrorYtd;
        m.ttwror_ytd_ann_pct = recon.ttwrorYtdAnn;
        m.ttwror_ytd_start_iso = recon.ytdStartDate;
        m.ttwror_ytd_days = ytdDays;
        m.ttwror_ytd_partial = false;
      }
    }
    const bp = bench && bench.portfolio;
    if (bp) {
      if (recon.ttwrorTotal != null) {
        bp.ttwror_total_pct = recon.ttwrorTotal;
        bp.ttwror_total_ann_pct = recon.ttwrorTotalAnn;
        bp.total = recon.ttwrorTotal;
        bp.days = reconDays;
      }
      if (recon.ttwrorYtd != null) {
        bp.ttwror_ytd_pct = recon.ttwrorYtd;
        bp.ttwror_ytd_ann_pct = recon.ttwrorYtdAnn;
        bp.ytd = recon.ttwrorYtd;
        bp.ytd_reason = null;
        bp.ytd_partial = false;
      }
    }
  }

  async function statePayload(extra) {
    const data = store.load();
    if (data && data.combined) data.combined.metrics = computePortfolioMetrics(data);
    const cfg = store.loadConfig();
    const checks = runChecks(data);
    const degiroRows = store.loadDegiroLedger();
    const ibkrLedger = store.loadIbkrLedger();
    const mh = loadMarketHistoryState(data, cfg, degiroRows, ibkrLedger);
    let bench = null;
    const indices = store.loadIndices();
    try {
      bench = benchmark.compare(data, indices, {
        benchmarks: cfg.benchmarks,
        dailySeries: mh.recon ? mh.recon.daily : null,
      });
    } catch (e) { bench = { error: 'No se ha podido calcular la comparación con los índices: ' + e.message }; }
    applyReconstructedTtwror(data, bench, mh.recon);
    let tax = null;
    try {
      tax = irpf.computeIrpf(data, {
        degiroRows,
        ibkrLedger,
        extraLedgers: store.loadExtraLedgers(),
      }, { today: todayIso() });
    } catch (e) { tax = { error: 'No se ha podido calcular la simulación fiscal: ' + e.message }; }
    return Object.assign({
      data,
      benchmark: bench,
      market_history: mh.summary,
      irpf: tax,
      checks,
      checksSummary: summarize(checks),
      config: {
        titular: cfg.titular,
        symbols: cfg.alphaVantage.symbols,
        autoFx: cfg.alphaVantage.autoFx,
        delayMs: cfg.alphaVantage.delayMs,
        feeCategories: FEE_CATEGORIES,
        benchmarks: cfg.benchmarks,
        movementTypes: TYPES,
      },
      status: {
        hasApiKey: !!apiKey(),
        hasYahoo: !!useYahooPrimary(),
        git: await store.gitInfo(),
        autoCommit: !!cfg.autoCommit,
        canUndo: store.listBackups().length > 0,
        today: todayIso(),
        brokers: brokersIn(data),
        dataFile: path.relative(root, store.dataFile).split(path.sep).join('/'),
      },
    }, extra || {});
  }

  /* ---------- importación de extractos ---------- */

  const KEY_FIGURES = [
    ['portfolio_value_total', 'Valor total de la cartera', (d) => d.combined.portfolio_value_total],
    ['total_contributions', 'Aportaciones netas', (d) => d.combined.total_contributions],
    ['portfolio_total_return', 'Rendimiento total', (d) => d.combined.portfolio_total_return],
    ['degiro_value_total', 'DEGIRO · valor de las posiciones', (d) => d.combined.degiro_value_total],
    ['degiro_realized_total', 'DEGIRO · resultado realizado', (d) => d.combined.degiro_realized_total],
    ['ibkr_nav', 'IBKR · valor de la cuenta', (d) => d.ibkr.nav_final],
    ['total_div_net', 'Dividendos netos', (d) => d.combined.total_div_net],
  ];

  /**
   * Calcula qué pasaría al importar estos archivos, sin guardar nada.
   * Devuelve { preview, data, ledgers, summary }.
   */
  function computeImport(files, mappings) {
    if (!Array.isArray(files) || !files.length) throw new UserError('No se ha recibido ningún archivo.');
    if (files.length > 12) throw new UserError('Demasiados archivos a la vez (máximo 12).');
    mappings = (mappings && typeof mappings === 'object') ? mappings : {};
    const current = store.load();
    let degiroRows = store.loadDegiroLedger();
    let ibkrLedger = store.loadIbkrLedger();
    let extraLedgers = store.loadExtraLedgers();
    let touchedDegiro = false, touchedIbkr = false, touchedExtra = false, degiroFileMax = null;
    const touchedExtraIds = new Set();
    const reports = [];
    const parseWarnings = [];
    const unmappedFiles = [];

    files.forEach((f, idx) => {
      const name = String((f && f.name) || 'archivo').slice(0, 120);
      const text = String((f && f.content) || '');
      try {
        if (degiro.looksLikeDegiro(text)) {
          const rows = degiro.parseDegiroCsv(text);
          const m = degiro.mergeLedger(degiroRows, rows);
          degiroRows = m.rows; touchedDegiro = true;
          const dates = rows.map((r) => degiro.dmyToIso(r[0])).sort();
          if (!degiroFileMax || dates[dates.length - 1] > degiroFileMax) degiroFileMax = dates[dates.length - 1];
          reports.push({ name, broker: 'DEGIRO', brokerId: 'degiro', from: dates[0], to: dates[dates.length - 1], total: rows.length, added: m.added, duplicates: m.duplicates });
        } else if (ibkr.looksLikeIbkr(text)) {
          const parsed = ibkr.parseIbkrCsv(text, name);
          const m = ibkr.mergeIbkr(ibkrLedger, parsed);
          ibkrLedger = m.ledger; touchedIbkr = true;
          reports.push({ name, broker: 'IBKR', brokerId: 'ibkr', from: parsed.statement.start, to: parsed.statement.end, total: m.added + m.duplicates, added: m.added, duplicates: m.duplicates, replaced: m.replaced, changed: m.changed });
        } else {
          const userMap = mappings[idx] || mappings[name] || null;
          const parsed = brokers.parseBrokerCsv(text, name, userMap);
          if (parsed.needsMapping) {
            unmappedFiles.push(Object.assign({ fileIndex: idx }, parsed));
            return;
          }
          const m = brokers.mergeBrokerLedger(extraLedgers, parsed.brokerId, parsed.brokerName, parsed.preset, parsed.events);
          extraLedgers = m.ledgers; touchedExtra = true;
          touchedExtraIds.add(parsed.brokerId);
          parseWarnings.push(...(parsed.warnings || []));
          const dates = parsed.events.map((e) => e.date).sort();
          reports.push({
            name, broker: parsed.brokerName, brokerId: parsed.brokerId,
            from: dates[0], to: dates[dates.length - 1],
            total: parsed.events.length, added: m.added, duplicates: m.duplicates,
          });
        }
      } catch (e) {
        if (e instanceof UserError) throw new UserError(`${name}: ${e.message}`);
        throw e;
      }
    });

    if (unmappedFiles.length) {
      return {
        data: current, added: 0,
        ledgers: { degiroRows: null, ibkrLedger: null, extraLedgers: null },
        summary: '',
        preview: {
          needsMapping: true,
          unmappedFiles,
          files: reports,
          blocking: [],
          warnings: parseWarnings,
          superseded: [],
          figures: [],
          added: 0,
          positions: { before: current.combined.open_positions_count, after: current.combined.open_positions_count },
          nothingNew: false,
        },
      };
    }

    // Los movimientos registrados a mano que este extracto de DEGIRO ya cubre dejan de contarse aparte.
    const working = JSON.parse(JSON.stringify(current));
    const superseded = [];
    if (touchedDegiro) {
      (working.journal || []).forEach((j) => {
        if (j.kind === 'movimiento' && !j.superseded && j.date && j.date <= degiroFileMax) {
          j.superseded = true; superseded.push({ id: j.id, date: j.date, summary: j.summary });
        }
      });
    }
    const hadLedger = store.loadDegiroLedger().length > 0;
    const built = rebuild(working, { degiroRows, ibkrLedger, extraLedgers }, hadLedger || touchedDegiro ? applyMovement : null);
    const data = built.data;
    const allWarnings = parseWarnings.concat(built.warnings || []);

    const blocking = [];
    const src = data.sources || {};
    if (src.degiro) {
      if (src.degiro.opening_balance != null && Math.abs(src.degiro.opening_balance) > 0.011) {
        blocking.push(`El extracto de DEGIRO no empieza al abrir la cuenta (parte de un saldo de ${fmtEur(src.degiro.opening_balance)}). Exporta el «Estado de cuenta» desde la fecha de apertura; puede solaparse con lo ya importado.`);
      }
      (src.degiro.balance_gaps || []).forEach((g) => blocking.push(`Faltan movimientos de DEGIRO entre el ${dateLabels(g.after).short} y el ${dateLabels(g.before).short}: exporta un extracto que cubra esas fechas (puede solaparse con los demás).`));
    }
    if (src.ibkr) {
      (src.ibkr.coverage_gaps || []).forEach((g) => blocking.push(`Falta el informe de IBKR del ${dateLabels(g.from).short} al ${dateLabels(g.to).short}: expórtalo también (puede solaparse con los demás).`));
    }
    const checks = runChecks(data);
    const failed = checks.filter((k) => !k.ok && k.level === 'error').map((k) => k.label);
    if (!blocking.length && failed.length) blocking.push('Con estos extractos los datos no cuadran: ' + failed.join('; ') + '.');

    const extraFigures = Array.from(touchedExtraIds).map((bid) => {
      const bAfter = (data.extra_brokers && data.extra_brokers[bid]) || {};
      const bBefore = (current.extra_brokers && current.extra_brokers[bid]) || {};
      return { id: `extra_${bid}`, label: `${bAfter.name || bid} · valor de la cuenta`, before: bBefore.nav_total || 0, after: bAfter.nav_total || 0 };
    });
    const figures = KEY_FIGURES.map(([id, label, get]) => ({ id, label, before: get(current), after: get(data) })).concat(extraFigures);
    const added = reports.reduce((a, r) => a + r.added, 0);
    const summary = reports.map((r) => `${r.name} (${r.broker}, ${r.added} ${r.added === 1 ? 'apunte nuevo' : 'apuntes nuevos'}${r.duplicates ? `, ${r.duplicates} ya estaban` : ''})`).join(' · ');
    return {
      data, added,
      ledgers: {
        degiroRows: touchedDegiro ? degiroRows : null,
        ibkrLedger: touchedIbkr ? ibkrLedger : null,
        extraLedgers: touchedExtra ? extraLedgers : null,
      },
      summary: `Extractos importados: ${summary}`,
      preview: {
        needsMapping: false,
        files: reports, blocking, warnings: allWarnings, superseded, figures, added,
        positions: { before: current.degiro_open_positions.length, after: data.degiro_open_positions.length },
        totalPositions: { before: current.combined.open_positions_count, after: data.combined.open_positions_count },
        degiro: src.degiro ? { from: src.degiro.date_min, to: src.degiro.date_max, rows: src.degiro.rows } : null,
        ibkr: src.ibkr ? { from: src.ibkr.date_min, to: src.ibkr.date_max, statements: src.ibkr.statements } : null,
        extra: src.extra || null,
        nothingNew: added === 0 && !reports.some((r) => r.changed),
      },
    };
  }

  const ISIN_RE = /^[A-Z]{2}[A-Z0-9]{9}[0-9]$/;
  const SYMBOL_KEY_RE = /^[A-Z0-9.\-:]{1,20}$/;

  function parseStrictNum(raw) {
    if (typeof raw === 'number') return isFinite(raw) ? raw : NaN;
    const s = String(raw == null ? '' : raw).trim().replace(/\s+/g, '');
    if (!s || !/^[+-]?(?:\d+(?:[.,]\d+)*|[.,]\d+)$/.test(s)) return NaN;
    let norm = s;
    const hasDot = norm.includes('.');
    const hasComma = norm.includes(',');
    if (hasDot && hasComma) {
      if (norm.lastIndexOf(',') > norm.lastIndexOf('.')) norm = norm.replace(/\./g, '').replace(',', '.');
      else norm = norm.replace(/,/g, '');
    } else if (hasComma) {
      const parts = norm.split(',');
      if (parts.length > 2) {
        if (parts.slice(1).every((p) => p.length === 3)) norm = parts.join('');
        else return NaN;
      } else {
        norm = norm.replace(',', '.');
      }
    } else if (hasDot) {
      const parts = norm.split('.');
      if (parts.length > 2) {
        if (parts.slice(1).every((p) => p.length === 3)) norm = parts.join('');
        else return NaN;
      }
    }
    const n = Number(norm);
    return isFinite(n) ? n : NaN;
  }

  function saveSymbolsConfig(newSymbols) {
    let raw = {};
    try { raw = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8')); } catch (e) { /* se crea */ }
    raw.alphaVantage = raw.alphaVantage || {};
    raw.alphaVantage.symbols = Object.assign({}, raw.alphaVantage.symbols);
    const autoFxSet = new Set(Array.isArray(raw.alphaVantage.autoFx) ? raw.alphaVantage.autoFx : []);
    Object.entries(newSymbols || {}).forEach(([k, v]) => {
      if (v == null) {
        delete raw.alphaVantage.symbols[k];
      } else {
        raw.alphaVantage.symbols[k] = v;
        if (v.cur && v.cur !== 'EUR') autoFxSet.add(v.cur);
      }
    });
    if (autoFxSet.size) raw.alphaVantage.autoFx = Array.from(autoFxSet);
    store.saveConfig(raw);
    return raw.alphaVantage.symbols;
  }

  function listOpenPositions(data) {
    const out = Array.isArray(data && data.degiro_open_positions) ? data.degiro_open_positions.slice() : [];
    Object.values((data && data.extra_brokers) || {}).forEach((b) => {
      if (b && Array.isArray(b.positions)) out.push(...b.positions);
    });
    return out;
  }

  function isValidSymbolKey(key, allowExplicitKey) {
    if (!key) return false;
    if (ISIN_RE.test(key)) return true;
    if (!SYMBOL_KEY_RE.test(key)) return false;
    if (allowExplicitKey) return true;
    const cfg = store.loadConfig();
    if (cfg.alphaVantage && cfg.alphaVantage.symbols && Object.prototype.hasOwnProperty.call(cfg.alphaVantage.symbols, key)) return true;
    const data = store.load();
    return Object.values((data && data.extra_brokers) || {}).some((b) =>
      (b && Array.isArray(b.positions)) && b.positions.some((p) => {
        const t = String((p && (p.ticker || p.id || p.isin)) || '').trim().toUpperCase();
        const id = String((p && p.id) || '').trim().toUpperCase();
        return t === key || id === key || id.split(':')[0] === key;
      })
    );
  }

  function manualDegiroTrades(data) {
    const namesByIsin = new Map();
    (data && data.degiro_open_positions || []).forEach((p) => { if (p.isin && p.name) namesByIsin.set(p.isin, p.name); });
    (data && data.degiro_realized || []).forEach((r) => { if (r.isin && r.name && !namesByIsin.has(r.isin)) namesByIsin.set(r.isin, r.name); });
    const out = [];
    (data && data.journal || []).forEach((j) => {
      if (!j || j.kind !== 'movimiento' || j.superseded) return;
      if (j.type !== 'compra' && j.type !== 'venta') return;
      const p = j.payload || {};
      const date = j.date || p.fecha || '';
      const isin = String(p.isin || '').split(':')[0].trim().toUpperCase();
      const qty = parseStrictNum(p.cantidad);
      const price = parseStrictNum(p.precio);
      const eur = parseStrictNum(p.importe_eur);
      const fee = parseStrictNum(p.comision_eur);
      if (!date || !isin || !(qty > 0) || !(eur > 0)) return;
      let pl = null;
      if (j.type === 'venta' && typeof j.summary === 'string') {
        const m = /resultado\s+([+-]?[\d.,]+)\s*€/.exec(j.summary);
        if (m) {
          const parsedPl = parseStrictNum(m[1]);
          if (isFinite(parsedPl)) pl = parsedPl;
        }
      }
      out.push({
        date,
        time: '',
        side: j.type,
        name: p.nombre || namesByIsin.get(isin) || isin,
        isin,
        qty,
        price: isFinite(price) ? price : null,
        cur: String(p.divisa || 'EUR').trim().toUpperCase(),
        eur,
        fee: isFinite(fee) ? fee : 0,
        pl,
      });
    });
    return out;
  }

  async function autoDetectSymbols(positions, existingSymbols, cfg, maxCount) {
    const autoSymbols = {};
    const canYahoo = !!(yfClient && typeof yfClient.searchSymbol === 'function');
    const preferYahoo = canYahoo && (useYahooPrimary() || !apiKey());
    if ((!apiKey() && !canYahoo) || !positions || !positions.length) return autoSymbols;
    const seen = new Set();
    const candidates = positions.filter((p) => {
      const k = p && (p.isin || p.ticker);
      if (!k || existingSymbols[k] || seen.has(k)) return false;
      seen.add(k);
      return true;
    }).slice(0, maxCount || (preferYahoo ? 25 : 10));
    if (!candidates.length) return autoSymbols;
    const delayMs = preferYahoo ? 150 : (cfg.alphaVantage.delayMs != null ? cfg.alphaVantage.delayMs : 1300);
    for (let i = 0; i < candidates.length; i++) {
      if (i > 0 && delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      const pos = candidates[i];
      const key = pos.isin || pos.ticker;
      const targetCur = String(pos.live_price_cur || pos.last_price_cur || '').trim().toUpperCase();
      const query = cleanSearchQuery(pos.name) || pos.name;
      if (!query) continue;
      try {
        let best = null;
        if (preferYahoo) {
          const res = await searchSymbolYahoo(pos.name, targetCur, pos.isin);
          best = res && res.best;
        }
        if (!best && apiKey()) {
          const matches = await client().symbolSearch(query);
          best = pickBestSymbolMatch(matches, { currency: targetCur, name: pos.name });
        }
        if (best && (!targetCur || !best.currency || best.currency === targetCur) && (!best.type || /^(equity|etf)$/i.test(best.type)) && best.matchScore >= 0.6) {
          autoSymbols[key] = {
            symbol: best.symbol,
            cur: best.currency || targetCur || 'EUR',
            label: best.region ? `${best.region}: ${best.symbol}` : best.symbol,
          };
        }
      } catch (e) {
        if (e instanceof QuoteError && ['rate_limited', 'bad_key', 'no_api_key', 'network'].includes(e.code)) break;
      }
    }
    if (Object.keys(autoSymbols).length) saveSymbolsConfig(autoSymbols);
    return autoSymbols;
  }

  async function searchSymbolYahoo(rawQuery, cur, isin) {
    if (!yfClient || typeof yfClient.searchSymbol !== 'function') return { query: rawQuery, matches: [], best: null };
    const cleanIsin = isin ? String(isin).trim().toUpperCase() : '';
    const cleaned = cleanSearchQuery(rawQuery) || rawQuery;
    let usedQuery = cleaned;
    let rawHits = [];
    if (cleanIsin && ISIN_RE.test(cleanIsin)) {
      try {
        rawHits = await yfClient.searchSymbol(cleanIsin);
        if (rawHits.length) usedQuery = cleanIsin;
      } catch (_) { rawHits = []; }
    }
    if (!rawHits.length && cleaned) {
      rawHits = await yfClient.searchSymbol(cleaned);
    }
    if (!rawHits.length && cleaned.toLowerCase() !== String(rawQuery || '').toLowerCase()) {
      usedQuery = rawQuery;
      rawHits = await yfClient.searchSymbol(rawQuery);
    }
    const matches = (rawHits || []).map((h, idx) => ({
      symbol: h.symbol,
      name: h.name || h.symbol,
      type: h.type || 'Equity',
      region: h.exchange || '',
      currency: h.currency || '',
      matchScore: Math.max(0.5, 1 - idx * 0.05),
      source: 'yahoo',
    }));
    const best = pickBestSymbolMatch(matches, { currency: cur, name: rawQuery });
    return { query: usedQuery, matches, best, source: 'yahoo' };
  }

  async function searchSymbol(rawQuery, cur, isin) {
    if (useYahooPrimary() && yfClient) {
      try {
        const yh = await searchSymbolYahoo(rawQuery, cur, isin);
        if (yh.matches.length || !apiKey()) return yh;
      } catch (_) {
        if (!apiKey()) throw _;
      }
    }
    if (!apiKey()) {
      if (yfClient) return searchSymbolYahoo(rawQuery, cur, isin);
      return client().symbolSearch(rawQuery); // lanza QuoteError('no_api_key')
    }
    try {
      const av = client();
      const cleaned = cleanSearchQuery(rawQuery) || rawQuery;
      let usedQuery = cleaned;
      let matches = await av.symbolSearch(cleaned);
      if (!matches.length && cleaned.toLowerCase() !== rawQuery.toLowerCase()) {
        usedQuery = rawQuery;
        matches = await av.symbolSearch(rawQuery);
      }
      if (!matches.length && yfClient) {
        try {
          const yh = await searchSymbolYahoo(rawQuery, cur, isin);
          if (yh.matches.length) return yh;
        } catch (_) {}
      }
      const best = pickBestSymbolMatch(matches, { currency: cur, name: rawQuery });
      return { query: usedQuery, matches, best };
    } catch (err) {
      if (yfClient) {
        try { return await searchSymbolYahoo(rawQuery, cur, isin); } catch (_) {}
      }
      throw err;
    }
  }

  /** Aplica un cambio sobre una copia; solo se guarda si todo cuadra. */
  function mutate(kind, apply) {
    return exclusive(async () => {
      const data = store.load();
      const before = summarize(runChecks(data));
      const result = apply(data);
      const after = runChecks(data);
      const sumAfter = summarize(after);
      if (sumAfter.errors > before.errors) {
        const broken = after.filter((k) => !k.ok && k.level === 'error').map((k) => k.label).join('; ');
        throw new UserError('No se ha guardado: con este cambio los datos dejarían de cuadrar (' + broken + ').');
      }
      store.addJournal(data, Object.assign({ kind, summary: result.summary }, result.journal || {}));
      benchmark.recordSnapshot(data, todayIso());
      const cfg = store.loadConfig();
      if (result.newSymbols && Object.keys(result.newSymbols).length) {
        saveSymbolsConfig(result.newSymbols);
      }
      store.save(data);
      const commit = await store.commit(`${kind}: ${result.summary}`, cfg);
      return statePayload({ saved: { summary: result.summary, commit } });
    });
  }

  async function api(req, res, url) {
    const route = `${req.method} ${url.pathname}`;

    if (route === 'GET /api/portfolio') return send(res, 200, await statePayload());

    if (route === 'GET /api/report') {
      // Informe para leer fuera de la aplicación: HTML autónomo (también sirve para imprimir a PDF) o texto.
      const format = url.searchParams.get('format') === 'md' ? 'md' : 'html';
      const data = store.load();
      const cfg = store.loadConfig();
      const rows = store.loadDegiroLedger();
      const ib = store.loadIbkrLedger();
      const extraLedgers = store.loadExtraLedgers();
      const extraTrades = Object.values((extraLedgers && extraLedgers.brokers) || {})
        .flatMap((entry) => (entry && entry.events && entry.events.length ? brokers.deriveBroker(entry, data).trades : []));
      const degiroTrades = (rows.length ? degiro.deriveDegiro(rows, data).trades : [])
        .concat(manualDegiroTrades(data))
        .sort((a, b) => String(a.date || '').localeCompare(String(b.date || '')));
      const mh = loadMarketHistoryState(data, cfg, rows, ib);
      if (data && data.combined) {
        data.combined.metrics = computePortfolioMetrics(data);
      }
      const reportBench = (() => {
        try {
          return benchmark.compare(data, store.loadIndices(), {
            benchmarks: cfg.benchmarks,
            dailySeries: mh.recon ? mh.recon.daily : null,
          });
        } catch (e) { return null; }
      })();
      applyReconstructedTtwror(data, reportBench, mh.recon);
      const model = report.buildReport(data, {
        anon: url.searchParams.get('anon') !== '0',
        includeTrades: url.searchParams.get('trades') !== '0',
        titular: cfg.titular, today: todayIso(),
        degiroTrades,
        ibkrTrades: (ib.events && ib.events.trades) || [],
        extraTrades,
        checks: summarize(runChecks(data)),
        benchmark: reportBench,
        irpf: (() => { try { return irpf.computeIrpf(data, { degiroRows: rows, ibkrLedger: ib, extraLedgers }, { today: todayIso() }); } catch (e) { return null; } })(),
      });
      const name = `cartera-${todayIso()}.${format}`;
      const headers = {
        'Content-Type': format === 'md' ? 'text/markdown; charset=utf-8' : 'text/html; charset=utf-8',
        'Content-Disposition': `${url.searchParams.get('download') === '1' ? 'attachment' : 'inline'}; filename="${name}"`,
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
      };
      return send(res, 200, format === 'md' ? report.toMarkdown(model) : report.toHtml(model), headers);
    }
    if (route === 'GET /api/import/template') {
      return send(res, 200, brokers.GENERIC_CSV_TEMPLATE, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="plantilla-openbrokercsv.csv"',
      });
    }
    if (route === 'GET /api/irpf/simulate') {
      const parseQ = (k, def) => {
        const raw = url.searchParams.get(k);
        if (raw == null || raw === '') return def;
        return parseStrictNum(raw);
      };
      const sim = irpf.simulateSale(
        store.load(),
        { degiroRows: store.loadDegiroLedger(), ibkrLedger: store.loadIbkrLedger(), extraLedgers: store.loadExtraLedgers() },
        {
          isin: url.searchParams.get('isin') || '',
          qty: parseQ('qty', NaN),
          priceEur: parseQ('price_eur', NaN),
          feeEur: parseQ('fee_eur', 0),
          date: url.searchParams.get('date') || todayIso(),
        },
        { today: todayIso() }
      );
      return send(res, 200, sim);
    }
    if (route === 'GET /api/quote') {
      const symbol = String(url.searchParams.get('symbol') || '').toUpperCase();
      if (!/^[A-Z0-9.\-]{1,15}$/.test(symbol)) throw new UserError('Símbolo no válido.');
      const tryYahooQuote = async () => {
        if (!yfClient || typeof yfClient.quote !== 'function') return null;
        const mapper = yfClient.toYahooSymbol || yfinance.toYahooSymbol;
        const ySym = mapper(symbol) || symbol;
        const q = await yfClient.quote(ySym);
        return { symbol, price: q.price, day: q.date, currency: q.currency, source: 'yahoo' };
      };
      if (useYahooPrimary()) {
        try {
          const q = await tryYahooQuote();
          if (q) return send(res, 200, q);
        } catch (_) { /* fallback a Alpha Vantage si hay clave */ }
      }
      if (!apiKey()) {
        if (yfClient) {
          try {
            const q = await tryYahooQuote();
            if (q) return send(res, 200, q);
          } catch (_) { /* reintentar con AV para devolver error coherente */ }
        }
        return send(res, 200, await client().quote(symbol));
      }
      try {
        return send(res, 200, await client().quote(symbol));
      } catch (err) {
        if (err instanceof QuoteError && yfClient) {
          try {
            const q = await tryYahooQuote();
            if (q) return send(res, 200, q);
          } catch (_) { /* devolver error original de AV */ }
        }
        throw err;
      }
    }
    if (route === 'GET /api/symbol-search') {
      const q = String(url.searchParams.get('q') || '').trim().slice(0, 120);
      const isin = String(url.searchParams.get('isin') || '').trim().toUpperCase();
      if (!q && !isin) throw new UserError('Falta el texto de búsqueda.', 'q');
      const curRaw = String(url.searchParams.get('cur') || '').trim().toUpperCase();
      if (curRaw && !/^[A-Z]{3}$/.test(curRaw)) throw new UserError('Divisa no válida.', 'cur');
      return send(res, 200, await searchSymbol(q || isin, curRaw || '', isin));
    }
    if (route === 'POST /api/symbols/autodetect') {
      await readBody(req);
      return send(res, 200, await exclusive(async () => {
        const data = store.load();
        const cfg = store.loadConfig();
        const existingSymbols = (cfg.alphaVantage && cfg.alphaVantage.symbols) || {};
        const extraPos = Object.values(data.extra_brokers || {}).flatMap((b) => (b && b.positions) || []);
        const allPos = (data.degiro_open_positions || []).concat(extraPos);
        const detected = await autoDetectSymbols(allPos, existingSymbols, cfg, 30);
        const freshCfg = store.loadConfig();
        return { ok: true, detected, symbols: (freshCfg.alphaVantage && freshCfg.alphaVantage.symbols) || {} };
      }));
    }
    if (route === 'GET /api/fx') {
      const cur = String(url.searchParams.get('currency') || '').toUpperCase();
      if (!/^[A-Z]{3}$/.test(cur) || cur === 'EUR') throw new UserError('Divisa no válida.');
      if (yfClient && typeof yfClient.fetchFrankfurterFx === 'function') {
        try {
          const fromDate = new Date(Date.parse(todayIso() + 'T00:00:00Z') - 10 * 86400000).toISOString().slice(0, 10);
          const fxRes = await yfClient.fetchFrankfurterFx([cur], { fromDate, toDate: todayIso() });
          const series = fxRes && fxRes.ratesByCur && fxRes.ratesByCur[cur];
          const dates = series ? Object.keys(series).sort() : [];
          if (dates.length) {
            const lastDay = dates[dates.length - 1];
            return send(res, 200, { currency: cur, rate: series[lastDay], day: lastDay, source: 'frankfurter' });
          }
        } catch (_) { /* fallback a Alpha Vantage */ }
      }
      return send(res, 200, await client().fx(cur));
    }
    if (route === 'POST /api/market-history/sync') {
      const body = await readBody(req);
      if (!yfClient || typeof yfClient.syncMarketHistory !== 'function') {
        throw new UserError('Sincronización de historial de mercado no disponible.');
      }
      return send(res, 200, await exclusive(async () => {
        const data = store.load();
        const cfg = store.loadConfig();
        const degiroRows = store.loadDegiroLedger();
        const ibkrData = store.loadIbkrLedger();
        const syncRes = await yfClient.syncMarketHistory({
          data,
          degiroRows,
          ibkrData,
          config: cfg,
          cachePath: marketHistoryPath,
          force: !!body.force,
          delayMs: typeof body.delayMs === 'number' ? body.delayMs : 50,
        });
        const reconstructor = yfClient.reconstructPortfolioHistory || yfinance.reconstructPortfolioHistory;
        const recon = reconstructor(data, degiroRows, syncRes.cache, cfg, { ibkrData });
        return {
          ok: true,
          fetchedSymbols: syncRes.fetchedSymbols,
          skippedSymbols: syncRes.skippedSymbols,
          syncModes: syncRes.syncModes,
          fxFetched: syncRes.fxFetched,
          fxCurrencies: syncRes.fxCurrencies,
          updatedAt: syncRes.cache && syncRes.cache.updated_at ? syncRes.cache.updated_at : new Date().toISOString(),
          ttwrorTotal: recon.ttwrorTotal,
          ttwrorYtd: recon.ttwrorYtd,
          ytdStartDate: recon.ytdStartDate,
          ytdStartValue: recon.ytdStartValue,
          coverage: recon.coverage,
          errors: syncRes.errors,
        };
      }));
    }
    if (route === 'GET /api/indices/daily') {
      // Último cierre de un índice de referencia, con los ~100 días anteriores (y su tipo de cambio):
      // se guardan para poder ver de cerca un día o una semana en la gráfica de comparación.
      const symbol = String(url.searchParams.get('symbol') || '').toUpperCase();
      const cfg = store.loadConfig();
      const b = (cfg.benchmarks && cfg.benchmarks.length ? cfg.benchmarks : benchmark.DEFAULT_BENCHMARKS).find((x) => x.symbol === symbol);
      if (!b) throw new UserError('Ese símbolo no es uno de los índices de referencia.');
      if (useYahooPrimary() && typeof yfClient.fetchDailyHistory === 'function') {
        try {
          const toDate = todayIso();
          const fromDate = new Date(Date.parse(toDate + 'T00:00:00Z') - 160 * 86400000).toISOString().slice(0, 10);
          const hist = await yfClient.fetchDailyHistory(b.symbol, { fromDate, toDate });
          const pts = mapToSortedPoints(hist && hist.closes);
          if (pts.length) {
            let fxPts = null;
            if (b.cur !== 'EUR' && typeof yfClient.fetchFrankfurterFx === 'function') {
              const fxRes = await yfClient.fetchFrankfurterFx([b.cur], { fromDate, toDate });
              fxPts = mapToSortedPoints(fxRes && fxRes.ratesByCur && fxRes.ratesByCur[b.cur]);
            }
            await exclusive(() => store.addIndexDaily(b.symbol, pts, b.cur, fxPts && fxPts.length ? fxPts : null));
            const [day, price] = pts[pts.length - 1];
            return send(res, 200, { symbol: b.symbol, price, day, source: 'yahoo' });
          }
        } catch (_) { /* fallback a Alpha Vantage */ }
      }
      const av = client();
      const r = await av.daily(b.symbol);
      let fxPts = null, cached = !!r.cached;
      if (b.cur !== 'EUR') { const f = await av.fxDaily('EUR', b.cur); fxPts = f.points; cached = cached && !!f.cached; }
      await exclusive(() => store.addIndexDaily(b.symbol, r.points, b.cur, fxPts));
      const [day, price] = r.points[r.points.length - 1];
      return send(res, 200, Object.assign({ symbol: b.symbol, price, day }, cached ? { cached: true } : {}));
    }

    if (route === 'POST /api/apikey') {
      const body = await readBody(req);
      const key = String(body.key || '').trim();
      if (!/^[A-Za-z0-9]{8,64}$/.test(key)) throw new UserError('La clave no tiene el formato esperado: son solo letras y números, sin espacios.', 'key');
      if (process.env.ALPHAVANTAGE_API_KEY) throw new UserError('La clave está fijada como variable de entorno del sistema; cámbiala ahí.', 'key');
      store.setEnvVar('ALPHAVANTAGE_API_KEY', key);
      return send(res, 200, { ok: true, hasApiKey: !!apiKey() });
    }
    if (route === 'POST /api/indices/refresh' || route === 'POST /api/benchmarks/refresh') {
      await readBody(req);
      return send(res, 200, await exclusive(async () => {
        // Por índice, su serie semanal ajustada y sus cierres diarios recientes; por divisa, el
        // cambio semanal y el diario. Con Yahoo Finance + Frankfurter es gratis e ilimitado.
        const cfg = store.loadConfig();
        const list = cfg.benchmarks && cfg.benchmarks.length ? cfg.benchmarks : benchmark.DEFAULT_BENCHMARKS;
        const flows = benchmark.contributionFlows(store.load());
        const from = flows.length ? new Date(Date.parse(flows[0].date) - 60 * 86400000).toISOString().slice(0, 10) : '2020-01-01';
        const toDate = todayIso();
        const currencies = Array.from(new Set(list.map((b) => b.cur).filter((c) => c !== 'EUR')));

        if (useYahooPrimary() && typeof yfClient.fetchDailyHistory === 'function') {
          const old = store.loadIndices() || {};
          const cache = { fetched: toDate, series: {}, fx: {}, daily: old.daily || {}, fxDaily: old.fxDaily || {} };
          for (const b of list) {
            const hist = await yfClient.fetchDailyHistory(b.symbol, { fromDate: from, toDate });
            const rawPts = mapToSortedPoints(hist && hist.closes);
            const adjPts = mapToSortedPoints((hist && hist.adjCloses) || (hist && hist.closes));
            cache.series[b.symbol] = { cur: b.cur, points: downsampleWeekly(adjPts).filter(([d]) => d >= from) };
            if (rawPts.length) cache.daily[b.symbol] = rawPts.slice(-120);
          }
          if (currencies.length && typeof yfClient.fetchFrankfurterFx === 'function') {
            const fxRes = await yfClient.fetchFrankfurterFx(currencies, { fromDate: from, toDate });
            for (const cur of currencies) {
              const pts = mapToSortedPoints(fxRes && fxRes.ratesByCur && fxRes.ratesByCur[cur]);
              cache.fx[cur] = downsampleWeekly(pts).filter(([d]) => d >= from);
              if (pts.length) cache.fxDaily[cur] = pts.slice(-120);
            }
          }
          store.saveIndices(cache);
          const asOf = Object.values(cache.series).reduce((m, s) => {
            const l = s.points.length ? s.points[s.points.length - 1][0] : m;
            return l < m ? l : m;
          }, '9999');
          const summary = `Índices actualizados hasta el ${dateLabels(asOf).short}`;
          const commit = await store.commit(`índices: ${list.map((b) => b.name).join(', ')} hasta ${asOf}`, cfg, ['data/indices.json']);
          return statePayload({ saved: { summary, commit } });
        }

        const av = client();
        const wait = () => new Promise((r) => setTimeout(r, cfg.alphaVantage.delayMs || 1300));
        const old = store.loadIndices() || {};
        const cache = { fetched: todayIso(), series: {}, fx: {}, daily: old.daily || {}, fxDaily: old.fxDaily || {} };
        let first = true;
        const step = async (fn) => { if (!first) await wait(); first = false; return fn(); };
        for (const b of list) {
          const pts = await step(() => av.weekly(b.symbol));
          cache.series[b.symbol] = { cur: b.cur, points: pts.filter(([d]) => d >= from) };
        }
        for (const cur of currencies) {
          const pts = await step(() => av.fxWeekly('EUR', cur));
          cache.fx[cur] = pts.filter(([d]) => d >= from);
        }
        store.saveIndices(cache);
        // Los diarios son un extra (para ver de cerca un día o una semana): si fallan, se sigue.
        let dailyNote = '';
        try {
          for (const b of list) { const r = await step(() => av.daily(b.symbol)); store.addIndexDaily(b.symbol, r.points, null, null); }
          for (const cur of currencies) { const r = await step(() => av.fxDaily('EUR', cur)); store.addIndexDaily(null, null, cur, r.points); }
        } catch (e) {
          if (!(e instanceof QuoteError)) throw e;
          dailyNote = ` · sin los cierres diarios (${e.message})`;
        }
        const asOf = Object.values(cache.series).reduce((m, s) => { const l = s.points.length ? s.points[s.points.length - 1][0] : m; return l < m ? l : m; }, '9999');
        const summary = `Índices actualizados hasta el ${dateLabels(asOf).short}${dailyNote}`;
        const commit = await store.commit(`índices: ${list.map((b) => b.name).join(', ')} hasta ${asOf}`, cfg, ['data/indices.json']);
        return statePayload({ saved: { summary, commit } });
      }));
    }
    if (route === 'DELETE /api/symbols') {
      const body = await readBody(req);
      const rawKey = url.searchParams.get('isin') || url.searchParams.get('key') || body.isin || body.key || '';
      const key = String(rawKey).trim().toUpperCase();
      if (!isValidSymbolKey(key, !!body.key || !!url.searchParams.get('key'))) {
        throw new UserError('ISIN o identificador de posición no válido.', 'isin');
      }
      const symbols = await exclusive(() => saveSymbolsConfig({ [key]: null }));
      return send(res, 200, { ok: true, isin: key, removed: true, symbols });
    }
    if (route === 'POST /api/symbols') {
      const body = await readBody(req);
      const key = String(body.isin || body.key || '').trim().toUpperCase();
      if (!isValidSymbolKey(key, !!body.key)) {
        throw new UserError('ISIN no válido (debe tener 12 caracteres).', 'isin');
      }
      const symbol = String(body.symbol == null ? '' : body.symbol).trim().toUpperCase();
      if (!symbol) {
        const symbols = await exclusive(() => saveSymbolsConfig({ [key]: null }));
        return send(res, 200, { ok: true, isin: key, removed: true, symbols });
      }
      if (!/^[A-Z0-9.\-]{1,15}$/.test(symbol)) throw new UserError('Símbolo de Alpha Vantage no válido.', 'symbol');
      if (ISIN_RE.test(symbol)) {
        throw new UserError('Eso es un ISIN, no un ticker de bolsa. Escribe el símbolo de Alpha Vantage (p. ej. VRT o ASML.AMS) o déjalo vacío para introducir el precio a mano.', 'symbol');
      }
      const cur = String(body.cur || '').trim().toUpperCase();
      if (!/^[A-Z]{3}$/.test(cur)) throw new UserError('Divisa no válida (código de 3 letras, p. ej. USD).', 'cur');
      const label = String(body.label || '').trim().slice(0, 80) || symbol;

      let quote = null;
      let warning = null;
      const tryYahooValidate = async () => {
        if (!yfClient || typeof yfClient.quote !== 'function') return null;
        const mapper = yfClient.toYahooSymbol || yfinance.toYahooSymbol;
        const ySym = mapper(symbol, key) || symbol;
        const q = await yfClient.quote(ySym);
        return { symbol, price: q.price, day: q.date, currency: q.currency, source: 'yahoo' };
      };
      if (useYahooPrimary() && yfClient) {
        try {
          quote = await tryYahooValidate();
        } catch (_) {
          if (apiKey()) {
            try { quote = await client().quote(symbol); } catch (err) {
              if (err instanceof QuoteError) {
                if (err.code === 'no_data' || err.code === 'premium') {
                  throw new UserError(`No se reconoce ni devuelve precio para «${symbol}». Revisa el ticker o déjalo vacío para introducir el precio a mano.`, 'symbol');
                }
                warning = err.message;
              } else { throw err; }
            }
          } else {
            throw new UserError(`Yahoo Finance no reconoce ni devuelve precio para «${symbol}». Revisa el ticker o déjalo vacío para introducir el precio a mano.`, 'symbol');
          }
        }
      } else if (apiKey()) {
        try {
          quote = await client().quote(symbol);
        } catch (err) {
          if (err instanceof QuoteError) {
            let yhQuote = null;
            if (yfClient) {
              try { yhQuote = await tryYahooValidate(); } catch (_) {}
            }
            if (yhQuote) {
              quote = yhQuote;
            } else if (err.code === 'no_data' || err.code === 'premium') {
              const msg = err.code === 'premium'
                ? `Alpha Vantage requiere un plan de pago para «${symbol}». Prueba otro mercado o déjalo manual.`
                : `No se reconoce ni devuelve precio para «${symbol}». Revisa el ticker o déjalo vacío para introducir el precio a mano.`;
              throw new UserError(msg, 'symbol');
            } else {
              warning = err.message;
            }
          } else {
            throw err;
          }
        }
      } else if (yfClient) {
        try {
          quote = await tryYahooValidate();
        } catch (_) {
          throw new UserError(`Yahoo Finance no reconoce ni devuelve precio para «${symbol}». Revisa el ticker o déjalo vacío para introducir el precio a mano.`, 'symbol');
        }
      }

      const entry = { symbol, cur, label };
      const symbols = await exclusive(() => saveSymbolsConfig({ [key]: entry }));
      const resp = { ok: true, isin: key, symbol, cur, label, entry, symbols };
      if (quote) resp.quote = quote;
      if (warning) resp.warning = warning;
      return send(res, 200, resp);
    }
    if (route === 'POST /api/prices') {
      const body = await readBody(req);
      return send(res, 200, await mutate('precios', (data) => applyPrices(data, body)));
    }
    if (route === 'POST /api/import/preview') {
      const body = await readBody(req, 16 * 1024 * 1024);
      return send(res, 200, await exclusive(async () => computeImport(body.files, body.mappings).preview));
    }
    if (route === 'POST /api/import') {
      const body = await readBody(req, 16 * 1024 * 1024);
      return send(res, 200, await exclusive(async () => {
        const beforeIsins = new Set(listOpenPositions(store.load()).map((p) => p && (p.isin || p.ticker)).filter(Boolean));
        const r = computeImport(body.files, body.mappings);
        if (r.preview.needsMapping) throw new UserError('Completa el mapeo de columnas antes de importar.');
        if (r.preview.blocking.length) throw new UserError('No se ha importado: ' + r.preview.blocking[0]);
        store.addJournal(r.data, { kind: 'importacion', summary: r.summary, files: r.preview.files });
        benchmark.recordSnapshot(r.data, todayIso());
        store.save(r.data, r.ledgers);

        // Autodetección best-effort de símbolos de Alpha Vantage para posiciones nuevas (máx. 10 consultas).
        const cfg = store.loadConfig();
        const existingSymbols = (cfg.alphaVantage && cfg.alphaVantage.symbols) || {};
        const newPositions = listOpenPositions(r.data).filter((p) => {
          const k = p && (p.isin || p.ticker);
          return k && !beforeIsins.has(k);
        });
        const autoSymbols = await autoDetectSymbols(newPositions, existingSymbols, cfg, 10);

        const commit = await store.commit(`importación: ${r.preview.files.map((f) => f.name).join(', ')}`, cfg);
        return statePayload({ saved: { summary: r.summary, commit }, autoSymbols });
      }));
    }
    if (route === 'POST /api/movements') {
      const body = await readBody(req);
      let newPosForDetect = null;
      const resPayload = await mutate('movimiento', (data) => {
        const covered = data.sources && data.sources.degiro && data.sources.degiro.date_max;
        if (covered && typeof body.fecha === 'string' && body.fecha < covered) {
          throw new UserError(`Los extractos importados ya cubren hasta el ${dateLabels(covered).short}. Si falta un movimiento anterior, importa un extracto más reciente en lugar de registrarlo a mano.`, 'fecha');
        }
        const beforeIsins = new Set((data.degiro_open_positions || []).map((p) => p.isin).filter(Boolean));
        const r = applyMovement(data, body);
        const payload = {};
        JOURNAL_FIELDS.forEach((k) => { if (body[k] != null && body[k] !== '') payload[k] = String(body[k]).slice(0, 100); });
        r.journal = { type: body.tipo, date: body.fecha, payload };
        if (body.tipo === 'compra' && !body.av_symbol) {
          const added = (data.degiro_open_positions || []).find((p) => p.isin && !beforeIsins.has(p.isin));
          if (added) newPosForDetect = added;
        }
        return r;
      });
      if (newPosForDetect && apiKey()) {
        const cfg = store.loadConfig();
        const existingSymbols = (cfg.alphaVantage && cfg.alphaVantage.symbols) || {};
        const autoSymbols = await exclusive(() => autoDetectSymbols([newPosForDetect], existingSymbols, cfg, 1));
        if (Object.keys(autoSymbols).length) {
          return send(res, 200, await statePayload({ saved: resPayload.saved, autoSymbols }));
        }
      }
      return send(res, 200, resPayload);
    }
    if (route === 'POST /api/undo') {
      await readBody(req);
      return send(res, 200, await exclusive(async () => {
        const current = store.load();
        const last = (current.journal || [])[current.journal ? current.journal.length - 1 : 0];
        const restored = store.undo();
        if (!restored) throw new UserError('No hay ningún cambio guardado que deshacer.');
        const summary = last ? last.summary : 'último cambio';
        const commit = await store.commit(`deshacer: ${summary}`, store.loadConfig());
        return statePayload({ saved: { summary: `Deshecho: ${summary}`, commit } });
      }));
    }
    return send(res, 404, { error: { code: 'not_found', message: 'Ruta desconocida.' } });
  }

  function serveStatic(req, res, url) {
    let rel;
    try { rel = decodeURIComponent(url.pathname); } catch (e) { return send(res, 400, 'Ruta no válida'); }
    if (rel.includes('\0')) return send(res, 400, 'Ruta no válida');
    if (rel === '/') rel = '/index.html';
    const file = path.normalize(path.join(publicDir, rel));
    if (!file.startsWith(publicDir + path.sep)) return send(res, 403, 'Prohibido');
    fs.readFile(file, (err, buf) => {
      if (err) return send(res, 404, 'No encontrado');
      const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
      const isFont = file.endsWith('.woff2');
      send(res, 200, buf, {
        'Content-Type': type,
        'Cache-Control': isFont ? 'public, max-age=31536000, immutable' : 'no-store',
        'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'",
        'Referrer-Policy': 'no-referrer',
      });
    });
  }

  function allowedHost(req) {
    // Protección frente a páginas web que intenten hablar con este servidor local.
    const host = String(req.headers.host || '').toLowerCase();
    const okHost = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host);
    if (!okHost) return false;
    const origin = req.headers.origin;
    if (origin && origin !== `http://${host}`) return false;
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      if (!/^application\/json\b/i.test(String(req.headers['content-type'] || ''))) return false;
      const site = req.headers['sec-fetch-site'];
      if (site && site !== 'same-origin') return false;
    }
    return true;
  }

  const server = http.createServer((req, res) => {
    let url;
    try { url = new URL(req.url, 'http://localhost'); } catch (e) { return send(res, 400, 'Petición no válida'); }
    if (!allowedHost(req)) return send(res, 403, { error: { code: 'forbidden', message: 'Origen no permitido.' } });
    if (url.pathname.startsWith('/api/')) {
      api(req, res, url).catch((err) => {
        if (err instanceof UserError) return send(res, 400, { error: { code: 'invalid', message: err.message, field: err.field } });
        if (err instanceof QuoteError) return send(res, err.code === 'network' ? 503 : 502, { error: { code: err.code, message: err.message } });
        if (!options.quiet) console.error(err);
        send(res, 500, { error: { code: 'internal', message: 'Error interno: ' + err.message } });
      });
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Método no permitido');
    serveStatic(req, res, url);
  });

  return { server, store };
}

function openBrowser(url) {
  const cmd = process.platform === 'win32' ? 'cmd' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  execFile(cmd, args, { windowsHide: true }, () => {});
}

if (require.main === module) {
  const major = parseInt(process.versions.node.split('.')[0], 10);
  if (major < 18) { console.error(`Hace falta Node.js 18 o superior (tienes ${process.versions.node}).`); process.exit(1); }
  const root = __dirname;
  const { server, store } = createApp(root);
  const env = store.loadEnv();
  const port = parseInt(env.PORT || '8765', 10);
  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') console.error(`El puerto ${port} ya está en uso. ¿Tienes la app abierta en otra ventana? Puedes usar otro con PORT=8766 en .env.`);
    else console.error(err.message);
    process.exit(1);
  });
  server.listen(port, '127.0.0.1', () => {
    const url = `http://localhost:${port}`;
    const sum = summarize(runChecks(store.load()));
    console.log('');
    console.log('  Panorama de Cartera');
    console.log('  ' + url);
    console.log('');
    console.log(`  Comprobaciones: ${sum.passed}/${sum.total} correctas` + (sum.errors ? `  ·  ${sum.errors} ERRORES (ejecuta "npm run check")` : ''));
    console.log(`  Cotizaciones:   Yahoo Finance + Frankfurter (sin clave)${(env.ALPHAVANTAGE_API_KEY || '').trim() ? ' · Alpha Vantage como respaldo' : ''}`);
    console.log('');
    console.log('  Pulsa Ctrl+C para cerrar.');
    if (process.argv.includes('--open')) openBrowser(url);
  });
}

module.exports = { createApp };
