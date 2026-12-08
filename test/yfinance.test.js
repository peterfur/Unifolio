'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const yf = require('../lib/yfinance');
const { parseDegiroCsv } = require('../lib/degiro');

function mockRes(body, ok = true, status = 200) {
  return {
    ok,
    status,
    async json() { return body; },
  };
}

function makeYahooChartResponse(symbol, currency, points, opts = {}) {
  const gmtoffset = opts.gmtoffset || 0;
  const timestamps = [];
  const closes = [];
  for (const [iso, price] of points) {
    const sec = Math.floor(new Date(iso + 'T12:00:00Z').getTime() / 1000) - gmtoffset;
    timestamps.push(sec);
    closes.push(price);
  }
  const lastPrice = closes.length ? closes[closes.length - 1] : null;
  const lastTs = timestamps.length ? timestamps[timestamps.length - 1] : null;
  const events = opts.splits ? { splits: opts.splits } : undefined;
  return {
    chart: {
      result: [{
        meta: {
          symbol,
          currency,
          gmtoffset,
          regularMarketPrice: opts.regularMarketPrice != null ? opts.regularMarketPrice : lastPrice,
          regularMarketTime: lastTs,
          chartPreviousClose: closes.length > 1 ? closes[closes.length - 2] : lastPrice,
          shortName: opts.shortName || symbol,
        },
        timestamp: timestamps,
        indicators: {
          quote: [{ close: closes }],
        },
        events,
      }],
      error: null,
    },
  };
}

/* ---------- 1. Symbol mapping ---------- */

test('toYahooSymbol maps known ISINs and generic AV suffixes', () => {
  assert.equal(yf.toYahooSymbol('', 'US5949181045'), 'MSFT');
  assert.equal(yf.toYahooSymbol('US5949181045', 'US5949181045'), 'MSFT');
  assert.equal(yf.toYahooSymbol('', 'US02079K3059'), 'GOOGL');
  assert.equal(yf.toYahooSymbol('GOOGL', 'US02079K3059'), 'GOOGL');

  // Generic suffix translations
  assert.equal(yf.toYahooSymbol('ADYEN.AMS'), 'ADYEN.AS');
  assert.equal(yf.toYahooSymbol('FOO.TRV'), 'FOO.V');
  assert.equal(yf.toYahooSymbol('CSU.TRT'), 'CSU.TO');
  assert.equal(yf.toYahooSymbol('SHOP.TOR'), 'SHOP.TO');
  assert.equal(yf.toYahooSymbol('AZN.LON'), 'AZN.L');
  assert.equal(yf.toYahooSymbol('MC.PAR'), 'MC.PA');
  assert.equal(yf.toYahooSymbol('ATCO-A.STO'), 'ATCO-A.ST');
  assert.equal(yf.toYahooSymbol('OPAP.ATH'), 'OPAP.AT');
  assert.equal(yf.toYahooSymbol('ITX.MAD'), 'ITX.MC');
  assert.equal(yf.toYahooSymbol('SAP.FRK'), 'SAP.F');

  // Unknown ISIN returns null
  assert.equal(yf.toYahooSymbol('XX0000000001', 'XX0000000001'), null);
  assert.equal(yf.toYahooSymbol(''), null);
});

/* ---------- 2. Yahoo Finance HTTP client ---------- */

test('fetchDailyHistory falls back from query1 to query2, handles splits & GBp', async () => {
  const calls = [];
  const fetchFn = async (url) => {
    calls.push(url);
    if (url.startsWith('https://query1.finance.yahoo.com')) {
      return mockRes({}, false, 503);
    }
    return mockRes(makeYahooChartResponse('MLI', 'USD', [
      ['2026-06-30', 55.0],
      ['2026-07-01', 56.0],
    ], {
      splits: {
        '1782864000': {
          date: Math.floor(new Date('2026-07-01T12:00:00Z').getTime() / 1000),
          numerator: 2,
          denominator: 1,
        },
      },
    }));
  };

  const res = await yf.fetchDailyHistory('MLI', {
    fromDate: '2026-06-01',
    toDate: '2026-07-10',
    fetchFn,
  });

  assert.equal(calls.length, 2);
  assert.ok(calls[0].startsWith('https://query1.finance.yahoo.com/v8/finance/chart/MLI'));
  assert.ok(calls[1].startsWith('https://query2.finance.yahoo.com/v8/finance/chart/MLI'));
  assert.equal(res.currency, 'USD');
  assert.equal(res.closes['2026-06-30'], 55);
  assert.equal(res.closes['2026-07-01'], 56);
  assert.equal(res.splits['2026-07-01'], 2);
  assert.equal(res.lastDate, '2026-07-01');

  // GBp pence normalization
  const gbpRes = await yf.fetchDailyHistory('SGLN.L', {
    fromDate: '2026-01-01',
    toDate: '2026-01-10',
    fetchFn: async () => mockRes(makeYahooChartResponse('SGLN.L', 'GBp', [['2026-01-05', 4520]])),
  });
  assert.equal(gbpRes.currency, 'GBP');
  assert.equal(gbpRes.closes['2026-01-05'], 45.2);
});

test('quote and searchSymbol parse Yahoo responses cleanly', async () => {
  const q = await yf.quote('TEA.AX', {
    fetchFn: async () => mockRes(makeYahooChartResponse('TEA.AX', 'AUD', [
      ['2026-12-01', 8.4],
      ['2026-12-02', 8.61],
    ], { gmtoffset: 39600, shortName: 'Tasmea Limited' })),
  });
  assert.equal(q.symbol, 'TEA.AX');
  assert.equal(q.price, 8.61);
  assert.equal(q.currency, 'AUD');
  assert.equal(q.date, '2026-12-02');

  const hits = await yf.searchSymbol('Microsoft Corp', {
    fetchFn: async () => mockRes({
      quotes: [
        { symbol: 'MSFT', shortname: 'Microsoft Corporation', exchange: 'NMS', quoteType: 'EQUITY', currency: 'USD' },
      ],
    }),
  });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].symbol, 'MSFT');
  assert.equal(hits[0].currency, 'USD');
});

/* ---------- 3. Frankfurter FX client ---------- */

test('fetchFrankfurterFx fetches all currencies in 1 call and falls back cleanly', async () => {
  const urls = [];
  const res = await yf.fetchFrankfurterFx(['USD', 'CAD', 'SEK', 'AUD', 'EUR'], {
    fromDate: '2025-12-30',
    toDate: '2026-01-02',
    fetchFn: async (url) => {
      urls.push(url);
      if (url.includes('api.frankfurter.dev')) {
        return mockRes({
          base: 'EUR',
          rates: {
            '2025-12-30': { AUD: 1.65, CAD: 1.50, SEK: 11.4, USD: 1.04 },
            '2026-01-02': { AUD: 1.66, CAD: 1.51, SEK: 11.3, USD: 1.05 },
          },
        });
      }
      throw new Error('unexpected url');
    },
  });

  assert.equal(urls.length, 1);
  assert.ok(urls[0].includes('symbols=AUD%2CCAD%2CSEK%2CUSD'));
  assert.equal(res.ratesByCur.USD['2025-12-30'], 1.04);
  assert.equal(res.ratesByCur.SEK['2026-01-02'], 11.3);
  assert.equal(res.lastDate, '2026-01-02');

  // Fallback to api.frankfurter.app when .dev fails, and Yahoo EUR{CUR}=X when both fail
  const fallbackUrls = [];
  const res2 = await yf.fetchFrankfurterFx(['USD'], {
    fromDate: '2026-01-01',
    toDate: '2026-01-05',
    fetchFn: async (url) => {
      fallbackUrls.push(url);
      if (url.includes('frankfurter')) return mockRes({}, false, 500);
      if (url.includes('EURUSD%3DX')) {
        return mockRes(makeYahooChartResponse('EURUSD=X', 'USD', [['2026-01-02', 1.08]]));
      }
      return mockRes({}, false, 404);
    },
  });
  assert.equal(fallbackUrls.length, 3); // frankfurter.dev -> frankfurter.app -> yahoo query1
  assert.equal(res2.ratesByCur.USD['2026-01-02'], 1.08);
});

/* ---------- 4. Persistent cache & incremental delta sync ---------- */

test('syncMarketHistory downloads full history once, skips when fresh, and fetches delta days later', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yf-cache-'));
  const cachePath = path.join(tmpDir, 'market-history.json');

  const data = {
    degiro_open_positions: [
      { isin: 'US5949181045', name: 'Microsoft', live_price_cur: 'USD', opened: '2025-12-01' },
      { isin: 'US02079K3059', name: 'Alphabet', live_price_cur: 'USD', opened: '2025-12-01' },
    ],
    degiro_realized: [],
    degiro_cashflow_events: [['2025-12-01', -5000]],
    live_meta: { fx: { EUR: 1, USD: 1.08 } },
  };

  const requests = [];
  const fetchFn = async (url) => {
    requests.push(url);
    if (url.includes('frankfurter.dev')) {
      return mockRes({
        base: 'EUR',
        rates: {
          '2025-11-25': { USD: 1.06 },
          '2025-12-31': { USD: 1.08 },
          '2026-01-05': { USD: 1.09 },
          '2026-01-12': { USD: 1.10 },
        },
      });
    }
    if (url.includes('/MSFT?')) {
      return mockRes(makeYahooChartResponse('MSFT', 'USD', [
        ['2025-11-25', 400],
        ['2025-12-31', 420],
        ['2026-01-05', 430],
        ['2026-01-12', 440],
      ]));
    }
    if (url.includes('/GOOGL?')) {
      return mockRes(makeYahooChartResponse('GOOGL', 'USD', [
        ['2025-11-25', 170],
        ['2025-12-31', 180],
        ['2026-01-05', 185],
        ['2026-01-12', 190],
      ]));
    }
    return mockRes({}, false, 404);
  };

  // Sync 1: full download up to 2026-01-05
  const s1 = await yf.syncMarketHistory({
    data,
    cachePath,
    fromDate: '2025-11-25',
    toDate: '2026-01-05',
    today: '2026-01-05',
    fetchFn,
  });
  assert.deepEqual(s1.fetchedSymbols, ['GOOGL', 'MSFT']);
  assert.equal(s1.syncModes['MSFT'], 'full');
  assert.equal(s1.fxFetched, true);
  assert.equal(s1.errors.length, 0);
  assert.equal(requests.length, 3); // MSFT + GOOGL + 1 Frankfurter call
  assert.ok(fs.existsSync(cachePath));

  // Sync 2: same date -> everything skipped (0 network calls!)
  requests.length = 0;
  const s2 = await yf.syncMarketHistory({
    data,
    cachePath,
    fromDate: '2025-11-25',
    toDate: '2026-01-05',
    today: '2026-01-05',
    fetchFn,
  });
  assert.equal(s2.fetchedSymbols.length, 0);
  assert.deepEqual(s2.skippedSymbols, ['GOOGL', 'MSFT']);
  assert.equal(s2.fxFetched, false);
  assert.equal(requests.length, 0);

  // Sync 3: 7 days later (2026-01-12) -> incremental delta ONLY (period1 >= 2025-12-31)
  // First trim lastDate to 2026-01-05 in cache to simulate real passage of time
  const loaded = yf.loadCache(cachePath);
  delete loaded.symbols['MSFT'].closes['2026-01-12'];
  loaded.symbols['MSFT'].lastDate = '2026-01-05';
  delete loaded.symbols['GOOGL'].closes['2026-01-12'];
  loaded.symbols['GOOGL'].lastDate = '2026-01-05';
  delete loaded.fx.USD['2026-01-12'];
  loaded.fxLastDate = '2026-01-05';
  loaded.updated_at = '2026-01-05T18:00:00.000Z';
  loaded.symbols['MSFT'].updatedAt = '2026-01-05T18:00:00.000Z';
  loaded.symbols['GOOGL'].updatedAt = '2026-01-05T18:00:00.000Z';
  yf.saveCache(cachePath, loaded);

  requests.length = 0;
  const s3 = await yf.syncMarketHistory({
    data,
    cachePath,
    fromDate: '2025-11-25',
    toDate: '2026-01-12',
    today: '2026-01-12',
    fetchFn,
  });
  assert.deepEqual(s3.fetchedSymbols, ['GOOGL', 'MSFT']);
  assert.equal(s3.syncModes['MSFT'], 'delta');
  assert.equal(s3.syncModes['GOOGL'], 'delta');
  assert.equal(s3.fxFetched, true);
  // Verify delta request started around 2025-12-31 (2026-01-05 - 5 days), NOT 2025-11-25
  const msftUrl = requests.find((u) => u.includes('/MSFT?'));
  const p1 = Number(/period1=(\d+)/.exec(msftUrl)[1]);
  assert.equal(new Date(p1 * 1000).toISOString().slice(0, 10), '2025-12-31');
  // Earlier history preserved!
  assert.equal(s3.cache.symbols['MSFT'].closes['2025-11-25'], 400);
  assert.equal(s3.cache.symbols['MSFT'].closes['2026-01-12'], 440);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

/* ---------- 5. Historical reconstruction & True Cash-Flow-Chained TTWROR ---------- */

test('computeTrueTtwror chains sub-periods accurately across external cash flows', () => {
  // Day 1: 1000 -> Day 2: 1100 (+10%), Day 3: +1000 deposit (starts at 2100), ends at 2310 (+10%)
  // True TTWROR = (1.10 * 1.10 - 1) = +21.00%, independent of deposit!
  const daily = [
    { date: '2026-01-01', value: 1000, contributions: 1000 },
    { date: '2026-01-02', value: 1100, contributions: 1000 },
    { date: '2026-01-03', value: 2310, contributions: 2000 },
  ];
  const flows = [
    { date: '2026-01-01', amount: 1000 },
    { date: '2026-01-03', amount: 1000 },
  ];
  const res = yf.computeTrueTtwror(daily, flows);
  assert.equal(res.pct, 21);

  // Flat market with huge deposit -> 0% exact
  const flatDaily = [
    { date: '2026-01-01', value: 1000, contributions: 1000 },
    { date: '2026-01-02', value: 6000, contributions: 6000 },
    { date: '2026-01-03', value: 6000, contributions: 6000 },
  ];
  const flatFlows = [
    { date: '2026-01-01', amount: 1000 },
    { date: '2026-01-02', amount: 5000 },
  ];
  assert.equal(yf.computeTrueTtwror(flatDaily, flatFlows).pct, 0);
});

test('reconstructPortfolioHistory handles DEGIRO + IBKR splits + strict TTWROR YTD from Jan 1', () => {
  // Minimal DEGIRO CSV: Deposit 1000 on 2025-12-01, buy 1 DEMO-EUR @ 1000 EUR
  const csv = [
    'Fecha,Hora,Fecha valor,Producto,ISIN,Descripción,Tipo,Variación,,Saldo,,ID Orden',
    '01-12-2025,10:05,01-12-2025,EMPRESA EUROPA S.A.,DE0000000001,Compra 1 DEME@1000 EUR (DE0000000001),,EUR,"-1000,00",EUR,"0,00",ord-1',
    '01-12-2025,09:00,01-12-2025,,,flatex Deposit,,EUR,"1000,00",EUR,"1000,00",',
  ].join('\n');
  const degiroRows = parseDegiroCsv(csv);

  // IBKR: Deposit 1000 EUR on 2025-12-01, buy 10 MSFT @ 100 USD (FX=1.0), 2-for-1 split on 2026-01-05
  const ibkrData = {
    events: {
      deposits: [{ date: '2025-12-01', cur: 'EUR', amount: 1000, eur: 1000 }],
      trades: [{
        date: '2025-12-01', id: 'US5949181045', symbol: 'MSFT', cur: 'USD',
        qty: 10, price: 100, proceeds: -1000, fee: 0, fee_eur: 0,
      }],
      dividends: [],
      withholding: [],
      fees: [],
      fxFees: [],
      actions: [{
        date: '2026-01-05',
        desc: 'MSFT(US5949181045) Desdoblamiento 2 para 1 (MSFT, MICROSOFT CORP, US5949181045)',
      }],
    },
  };

  const data = {
    degiro_cashflow_events: [['2025-12-01', -1000]],
    ibkr: { contribution_events: [['2025-12-01', 1000]] },
    live_meta: { valuation_iso: '2026-01-10', fx: { EUR: 1, USD: 1 } },
  };

  // Yahoo returns SPLIT-ADJUSTED closes for MSFT: 50 on Dec 1 (unadjusted 100), 60 on Dec 31 (unadjusted 120), 60 on Jan 5 (unadjusted 60 post-split), 66 on Jan 10 (+10% YTD)
  // DEME.DE: 1000 on Dec 1, 1200 on Dec 31 (+20%), 1320 on Jan 10 (+10% YTD)
  const cache = {
    version: 1,
    isinToYahoo: { DE0000000001: 'DEME.DE', US5949181045: 'MSFT' },
    symbols: {
      'DEME.DE': {
        currency: 'EUR',
        closes: { '2025-12-01': 1000, '2025-12-31': 1200, '2026-01-10': 1320 },
        splits: {},
      },
      MSFT: {
        currency: 'USD',
        closes: { '2025-12-01': 50, '2025-12-31': 60, '2026-01-05': 60, '2026-01-10': 66 },
        splits: { '2026-01-05': 2 },
      },
    },
    fx: { USD: { '2025-12-01': 1, '2025-12-31': 1, '2026-01-10': 1 } },
  };

  const res = yf.reconstructPortfolioHistory(data, degiroRows, cache, {}, { ibkrData, toDate: '2026-01-10' });

  // On 2025-12-01: DEME=1000 + MSFT(10 * 50 * 2)=1000 -> 2000
  assert.equal(res.daily[0].value, 2000);
  // On 2026-01-01 (forward-filled from 2025-12-31): DEME=1200 + MSFT(10 * 60 * 2)=1200 -> 2400
  assert.equal(res.ytdStartDate, '2026-01-01');
  assert.equal(res.ytdStartValue, 2400);
  // On 2026-01-05 (split day): DEME=1200 + MSFT(20 * 60 * 1)=1200 -> 2400 (NO split jump!)
  const jan5 = res.daily.find((p) => p.date === '2026-01-05');
  assert.equal(jan5.value, 2400);
  // On 2026-01-10: DEME=1320 + MSFT(20 * 66 * 1)=1320 -> 2640
  assert.equal(res.daily[res.daily.length - 1].value, 2640);

  // Total TTWROR: 2000 -> 2640 = +32.00%
  assert.equal(res.ttwrorTotal, 32);
  // Strict YTD TTWROR: 2400 -> 2640 = +10.00%
  assert.equal(res.ttwrorYtd, 10);
  assert.equal(res.coverage.jan1Covered, true);
  assert.deepEqual(res.coverage.full, ['DE0000000001', 'US5949181045']);

  // Now test WITHOUT Jan 1 market data (empty cache) -> strict ttwrorYtd MUST be null!
  const emptyRes = yf.reconstructPortfolioHistory(data, degiroRows, yf.emptyCache(), {}, { ibkrData, toDate: '2026-01-10' });
  assert.equal(emptyRes.ttwrorYtd, null);
  assert.equal(emptyRes.ytdStartDate, null);
  assert.equal(emptyRes.coverage.jan1Covered, false);
});
