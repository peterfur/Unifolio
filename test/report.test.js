'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { freshData, tempProject, listen, close, raw } = require('./helpers');
const { buildReport, toMarkdown, toHtml } = require('../lib/report');
const { recomputeDerived } = require('../lib/calc');
const { createApp } = require('../server');
const { sampleDegiro, sampleIbkr } = require('./extractos');

const OPTS = { today: '2026-11-16', titular: 'Nombre Apellido', anon: true, includeTrades: true, checks: { total: 41, errors: 0 } };

test('informe: las cifras del resumen son las del panel', () => {
  const d = recomputeDerived(freshData());
  const md = toMarkdown(buildReport(d, OPTS));
  assert.match(md, /^# Informe de cartera · 16 nov 2026\n/);
  assert.match(md, /\| Patrimonio neto \(posiciones \+ efectivo\) \| 27\.695,06 € \| 25\.307,05 € \| 2\.388,01 € \|/);
  assert.match(md, /\| Aportaciones netas \(ingresos − retiradas\) \| 19\.553,40 € \| 17\.903,40 € \| 1\.650,00 € \|/);
  assert.match(md, /\| Rendimiento total acumulado \| \+8\.141,66 € \| \+7\.403,65 € \| \+738,01 € \|/);
  assert.match(md, /formato español/);
  assert.match(md, /precios de mercado del 2 oct 2026/);
});

test('informe: con una sola cuenta (solo IBKR) adapta la cabecera y omite secciones vacías de DEGIRO', () => {
  const { emptyPortfolio } = require('../lib/empty');
  const d = emptyPortfolio();
  d.ibkr.account = 'U0000001'; d.ibkr.period_start = '2025-01-01'; d.ibkr.period_end = '2025-12-31';
  d.ibkr.contributions = 1000; d.ibkr.nav_final = 1100; d.ibkr.cash_final = 1100;
  d.ibkr.contribution_events = [['2025-01-02', 1000]];
  recomputeDerived(d);
  const md = toMarkdown(buildReport(d, OPTS));
  assert.match(md, /en Interactive Brokers \(IBKR\)\./);
  assert.ok(!md.includes('dos brókers'));
  assert.ok(!md.includes('## Resultado realizado por valor en DEGIRO'));
  assert.ok(!md.includes('## Operativa en DEGIRO'));
  assert.ok(!/undefined|NaN|null|Infinity/.test(md));
});

test('informe: una fila por posición, con pesos que suman 100 %', () => {
  const d = recomputeDerived(freshData());
  const rep = buildReport(d, OPTS);
  const pos = rep.sections.find((s) => s.title === 'Posiciones abiertas').tables[0];
  assert.equal(pos.rows.length, d.degiro_open_positions.length + d.ibkr.positions.length + 1);
  const weights = pos.rows.slice(0, -1).map((r) => parseFloat(r[6].replace(',', '.')));
  assert.ok(Math.abs(weights.reduce((a, b) => a + b, 0) - 100) < 0.5);
  assert.ok(weights.every((w, i) => i === 0 || weights[i - 1] >= w), 'ordenadas de mayor a menor');
  assert.equal(pos.rows[pos.rows.length - 1][0], 'Total');
  const cur = rep.sections.find((s) => s.title === 'Posiciones abiertas').tables[1];
  assert.ok(Math.abs(cur.rows.reduce((a, r) => a + parseFloat(r[2].replace(',', '.')), 0) - 100) < 0.5);
});

test('informe: con «ocultar» no aparecen ni el nombre ni la cuenta; sin él, sí', () => {
  const d = recomputeDerived(freshData());
  const hidden = toMarkdown(buildReport(d, OPTS)) + toHtml(buildReport(d, OPTS));
  assert.ok(!hidden.includes('Nombre Apellido') && !hidden.includes(d.ibkr.account));
  const shown = toMarkdown(buildReport(d, Object.assign({}, OPTS, { anon: false })));
  assert.ok(shown.includes('Nombre Apellido') && shown.includes(d.ibkr.account));
});

test('informe: el HTML es un único archivo sin scripts ni recursos externos, y escapa el texto', () => {
  const d = recomputeDerived(freshData());
  d.degiro_open_positions[0].name = 'Acme <script>alert(1)</script> & Co';
  const html = toHtml(buildReport(d, OPTS));
  assert.match(html, /^<!doctype html>/);
  assert.ok(!/<script/i.test(html));
  assert.ok(!/(src|href)\s*=/i.test(html), 'no enlaza nada de fuera');
  assert.ok(html.includes('Acme &lt;script&gt;alert(1)&lt;/script&gt; &amp; Co'));
  const md = toMarkdown(buildReport(Object.assign(d, {}), OPTS));
  assert.ok(md.split('\n').filter((l) => l.startsWith('|')).every((l) => l.endsWith('|')), 'ninguna tabla se rompe');
  assert.ok(!/undefined|NaN|null|Infinity/.test(md + html));
});

test('informe: las mismas tablas en HTML y en texto', () => {
  const d = recomputeDerived(freshData());
  const rep = buildReport(d, OPTS);
  const rows = rep.sections.reduce((a, s) => a + s.tables.reduce((b, t) => b + t.rows.length, 0), 0);
  assert.equal((toHtml(rep).match(/<tr/g) || []).length, rows + rep.sections.reduce((a, s) => a + s.tables.length, 0));
  assert.equal(toMarkdown(rep).split('\n').filter((l) => l.startsWith('| ')).length, rows + 2 * rep.sections.reduce((a, s) => a + s.tables.length, 0));
});

test('servidor: informe en HTML y en texto, antes y después de importar extractos', async (t) => {
  const dir = tempProject();
  delete process.env.ALPHAVANTAGE_API_KEY;
  const { server } = createApp(dir, { quiet: true });
  const port = await listen(server);
  t.after(() => close(server));
  const before = fs.readFileSync(path.join(dir, 'data', 'portfolio.json'), 'utf8');

  const h = await raw(port, 'GET', '/api/report?format=html&download=1');
  assert.equal(h.status, 200);
  assert.match(h.headers['content-type'], /^text\/html/);
  assert.match(h.headers['content-disposition'], /^attachment; filename="cartera-\d{4}-\d{2}-\d{2}\.html"$/);
  assert.match(h.headers['content-security-policy'], /default-src 'none'/);
  assert.ok(!h.text.includes('Todas las operaciones'), 'sin extractos importados no hay listado de operaciones');
  const m = await raw(port, 'GET', '/api/report?format=md');
  assert.match(m.headers['content-type'], /^text\/markdown/);
  assert.match(m.headers['content-disposition'], /^inline/);
  assert.ok(!m.text.includes('Usuario Demo'), 'por defecto, sin nombre');
  assert.equal(fs.readFileSync(path.join(dir, 'data', 'portfolio.json'), 'utf8'), before, 'pedir el informe no modifica nada');

  const { first } = sampleIbkr();
  const imp = await raw(port, 'POST', '/api/import', { body: { files: [{ name: 'd.csv', content: sampleDegiro().csv() }, { name: 'i.csv', content: first }] } });
  assert.equal(imp.status, 200);
  const after = (await raw(port, 'GET', '/api/report?format=md')).text;
  assert.match(after, /\*\*DEGIRO \(\d+ órdenes ejecutadas\)\*\*/);
  assert.match(after, /\*\*Interactive Brokers \(\d+ operaci/);
  assert.match(after, /\| 2024-0\d-\d\d \| (Compra|Venta) \|/);
  assert.ok(!(await raw(port, 'GET', '/api/report?format=md&trades=0')).text.includes('Todas las operaciones'));
  assert.ok(!/undefined|NaN|null|Infinity/.test(after));
});

test('informe: total de Posiciones abiertas coincide con Resumen (escalado k IBKR), muestra sensibilidad -10 % divisa, TTWROR null como — y lotes abiertos FIFO', () => {
  const d = recomputeDerived(freshData());
  // Forzar TTWROR YTD null para verificar render limpio con —
  d.combined.metrics.ttwror_ytd_pct = null;
  const irpfOnlyOpen = {
    hasData: true,
    years: [],
    openPositions: [
      { isin: 'US92537N1081', name: 'Vertiv Holdings Co Class A', qty: 30, costEur: 4430.18, lots: [{ date: '2026-11-25', account: 'DEGIRO', qty: 30, unitCostEur: 147.6727 }] },
    ],
    pendingBlocked: [],
  };
  const rep = buildReport(d, Object.assign({}, OPTS, { irpf: irpfOnlyOpen }));
  const md = toMarkdown(rep);

  // 1. Total de Posiciones abiertas coincide con Valor de las posiciones en Resumen
  const sumTable = rep.sections.find((s) => s.title === 'Resumen').tables[0];
  const valRow = sumTable.rows.find((r) => r[0] === 'Valor de las posiciones');
  const posTable = rep.sections.find((s) => s.title === 'Posiciones abiertas').tables[0];
  assert.equal(posTable.rows[posTable.rows.length - 1][5], valRow[1]);

  // 2. Exposición por divisa incluye columna Impacto -10 % divisa y nota de sensibilidad
  const curTable = rep.sections.find((s) => s.title === 'Posiciones abiertas').tables[1];
  assert.equal(curTable.head[3], 'Impacto −10 % divisa');
  assert.match(md, /Sensibilidad a divisa:/);

  // 3. TTWROR YTD null se pinta como — (nunca 0,00 % ni NaN)
  const ttwRow = sumTable.rows.find((r) => r[0] === 'TTWROR acumulada (YTD)');
  assert.equal(ttwRow[1], '—');

  // 4. Sección IRPF se renderiza con lotes abiertos FIFO aunque years esté vacío
  assert.match(md, /Acciones en cartera \(lotes abiertos FIFO\)/);
  assert.match(md, /Vertiv Holdings Co Class A \| US92537N1081 \| 30 \| 4\.430,18 €/);
  assert.ok(!/undefined|NaN|null|Infinity/.test(md));
});
