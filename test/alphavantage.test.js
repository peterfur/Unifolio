'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { cleanSearchQuery, pickBestSymbolMatch, symbolSearch, QuoteError } = require('../lib/alphavantage');

test('cleanSearchQuery: limpia sufijos típicos de brókers conservando fallback', () => {
  assert.equal(cleanSearchQuery('Vertiv Holdings Co Class A'), 'Vertiv');
  assert.equal(cleanSearchQuery('Asml Holding N.V.'), 'Asml');
  assert.equal(cleanSearchQuery('Medpace Holdings, Inc.'), 'Medpace');
  assert.equal(cleanSearchQuery('The Descartes Systems Group Inc.'), 'Descartes Systems');
  assert.equal(cleanSearchQuery('Vitec Software Group Ab (Publ) Class'), 'Vitec Software');
  assert.equal(cleanSearchQuery('Adr On Kaspi.Kz Ao'), 'Kaspi.Kz');
  assert.equal(cleanSearchQuery('Kri-Kri Milk Industry S.A.'), 'Kri-Kri Milk Industry');
  assert.equal(cleanSearchQuery('Meta Platforms, Inc. Class A'), 'Meta Platforms');
  assert.equal(cleanSearchQuery('3M Co.'), '3M');
  assert.equal(cleanSearchQuery('Holdings Inc.'), 'Holdings');
  assert.equal(cleanSearchQuery(''), '');
});

test('pickBestSymbolMatch: prioriza divisa exacta, tipo Equity y matchScore', () => {
  const matches = [
    { symbol: 'VRT.DEX', name: 'Vertiv Holdings Co', type: 'Equity', region: 'XETRA', currency: 'EUR', matchScore: 0.9 },
    { symbol: 'VRT', name: 'Vertiv Holdings Co', type: 'Equity', region: 'United States', currency: 'USD', matchScore: 0.85 },
    { symbol: 'VRTX', name: 'Vertex Pharmaceuticals Inc', type: 'Equity', region: 'United States', currency: 'USD', matchScore: 0.7 },
    { symbol: 'VRTF', name: 'Vertiv ETF', type: 'ETF', region: 'United States', currency: 'USD', matchScore: 0.95 },
  ];

  const bestUsd = pickBestSymbolMatch(matches, { currency: 'USD', name: 'Vertiv Holdings Co Class A' });
  assert.equal(bestUsd.symbol, 'VRT');

  const bestEur = pickBestSymbolMatch(matches, { currency: 'EUR', name: 'Vertiv Holdings Co Class A' });
  assert.equal(bestEur.symbol, 'VRT.DEX');

  assert.equal(pickBestSymbolMatch([], { currency: 'USD' }), null);
});

test('symbolSearch: consulta SYMBOL_SEARCH, normaliza resultados y maneja errores/rate-limit', async (t) => {
  const originalFetch = global.fetch;
  t.after(() => { global.fetch = originalFetch; });

  const calls = [];
  let responseBody = {
    bestMatches: [
      {
        '1. symbol': 'VRT',
        '2. name': 'Vertiv Holdings Co',
        '3. type': 'Equity',
        '4. region': 'United States',
        '8. currency': 'USD',
        '9. matchScore': '0.8889',
      },
      {
        '1. symbol': 'VRT.DEX',
        '2. name': 'Vertiv Holdings Co',
        '3. type': 'Equity',
        '4. region': 'XETRA',
        '8. currency': 'EUR',
        '9. matchScore': '0.6500',
      },
    ],
  };

  global.fetch = async (url) => {
    calls.push(String(url));
    return {
      ok: true,
      status: 200,
      async json() { return responseBody; },
    };
  };

  const res = await symbolSearch('Vertiv', 'TESTKEY123');
  assert.equal(calls.length, 1);
  assert.match(calls[0], /function=SYMBOL_SEARCH/);
  assert.match(calls[0], /keywords=Vertiv/);
  assert.match(calls[0], /apikey=TESTKEY123/);
  assert.equal(res.length, 2);
  assert.deepEqual(res[0], {
    symbol: 'VRT',
    name: 'Vertiv Holdings Co',
    type: 'Equity',
    region: 'United States',
    currency: 'USD',
    matchScore: 0.8889,
  });

  // Sin clave
  await assert.rejects(() => symbolSearch('Vertiv', ''), (err) => err instanceof QuoteError && err.code === 'no_api_key');

  // Rate limit
  responseBody = { Information: 'Our standard API rate limit is 25 requests per day.' };
  await assert.rejects(() => symbolSearch('Vertiv', 'TESTKEY123'), (err) => err instanceof QuoteError && err.code === 'rate_limited');

  // Error de red
  global.fetch = async () => { throw new Error('ECONNREFUSED'); };
  await assert.rejects(() => symbolSearch('Vertiv', 'TESTKEY123'), (err) => err instanceof QuoteError && err.code === 'network');
});
