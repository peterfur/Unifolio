'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { tempProject, listen, close, raw, near } = require('./helpers');
const { sampleDegiro, sampleIbkr } = require('./extractos');
const { addMonthsIso, calcSavingsTax, runIrpfEngine, computeIrpf, simulateSale } = require('../lib/irpf');
const { createApp } = require('../server');

const tr = (o) => Object.assign({ seq: 0, time: '10:00', account: 'DEGIRO', isin: 'US0000000001', name: 'Acme', cur: 'EUR', fee: 0, approx: false }, o);

test('IRPF: cómputo de 2 meses de fecha a fecha (art. 5 CC)', () => {
  assert.equal(addMonthsIso('2026-05-15', -2), '2026-03-15');
  assert.equal(addMonthsIso('2026-05-15', 2), '2026-07-15');
  assert.equal(addMonthsIso('2026-12-31', 2), '2027-02-28');
  assert.equal(addMonthsIso('2023-12-31', 2), '2024-02-29'); // bisiesto
  assert.equal(addMonthsIso('2026-03-31', -2), '2026-01-31');
});

test('IRPF: escala del ahorro España territorio común (2024 hasta 28 %, desde 2025 hasta 30 %)', () => {
  // 6.000 € al 19 % = 1.140 €
  assert.equal(calcSavingsTax(6000, 2025).tax, 1140);
  // 10.000 € = 6.000*0,19 + 4.000*0,21 = 1.140 + 840 = 1.980 €
  const t10 = calcSavingsTax(10000, 2025);
  assert.equal(t10.tax, 1980);
  assert.equal(t10.marginalPct, 21);
  // 350.000 €: el exceso de 50.000 € sobre 300.000 € tributa al 28 % en 2024 y al 30 % desde 2025
  const t24 = calcSavingsTax(350000, 2024);
  const t25 = calcSavingsTax(350000, 2025);
  assert.equal(t25.tax - t24.tax, 1000); // 50.000 × (30% - 28%)
  assert.equal(t24.marginalPct, 28);
  assert.equal(t25.marginalPct, 30);
  assert.equal(calcSavingsTax(-500, 2026).tax, 0);
});

test('IRPF: FIFO global por ISIN uniendo DEGIRO e IBKR y ajustando splits', () => {
  // Compra 10 en DEGIRO a 10 € (+2 € com. = 102 €) y 10 en IBKR a 20 € (+0 € = 200 €).
  // Split 2:1 en IBKR -> el lote de IBKR pasa a 20 títulos (coste unitario 10 €).
  // Venta de 15 en IBKR a 15 € (225 €): consume los 10 de DEGIRO (102 €) + 5 de IBKR (50 €) = coste 152 €, ganancia +73 €.
  const r = runIrpfEngine({
    trades: [
      tr({ seq: 1, date: '2025-01-10', account: 'DEGIRO', side: 'compra', qty: 10, eur: 100, fee: 2 }),
      tr({ seq: 2, date: '2025-02-10', account: 'IBKR', side: 'compra', qty: 10, eur: 200, fee: 0 }),
      tr({ seq: 3, date: '2025-06-10', account: 'IBKR', side: 'venta', qty: 15, eur: 225, fee: 0 }),
    ],
    splits: [{ date: '2025-05-01', isin: 'US0000000001', factor: 2, account: 'IBKR' }],
    dividends: [],
    interests: [],
  }, { today: '2025-12-31' });
  const s = r.years[0].sales[0];
  assert.equal(s.costEur, 152);
  assert.equal(s.gain, 73);
  assert.equal(s.slices.length, 2);
  assert.equal(s.slices[0].buyAccount, 'DEGIRO');
  assert.equal(s.slices[1].buyAccount, 'IBKR');
  assert.equal(r.openPositions[0].qty, 15);
  assert.equal(r.openPositions[0].costEur, 150);
});

test('IRPF: regla de los 2 meses — venta total sin recompra NO bloquea; recompra parcial en otro bróker SÍ bloquea y libera al vender', () => {
  // Caso A: compra 10 el 1 mar, vende los 10 con pérdida el 20 mar, sin recompra -> NO bloquea.
  const noBlock = runIrpfEngine({
    trades: [
      tr({ seq: 1, date: '2025-03-01', side: 'compra', qty: 10, eur: 1000 }),
      tr({ seq: 2, date: '2025-03-20', side: 'venta', qty: 10, eur: 800 }),
    ],
    dividends: [], interests: [],
  }, { today: '2025-12-31' });
  assert.equal(noBlock.years[0].sales[0].blockedQty, 0);
  assert.equal(noBlock.years[0].gppYear, -200);

  // Caso B: compra 10 en DEGIRO en ene (1.000 €), vende 10 el 10 may por 700 € (-300 € pérdida),
  // recompra 4 en IBKR el 1 jun (dentro de +2 meses) -> bloquea 4/10 = -120 €, computa -180 € en 2025.
  // En 2026 vende los 4 de IBKR por 400 € (+100 €) -> libera los -120 € en 2026 (GPP 2026 = -20 €).
  const crossBroker = runIrpfEngine({
    trades: [
      tr({ seq: 1, date: '2025-01-10', account: 'DEGIRO', side: 'compra', qty: 10, eur: 1000 }),
      tr({ seq: 2, date: '2025-05-10', account: 'DEGIRO', side: 'venta', qty: 10, eur: 700 }),
      tr({ seq: 3, date: '2025-06-01', account: 'IBKR', side: 'compra', qty: 4, eur: 300 }),
      tr({ seq: 4, date: '2026-03-15', account: 'IBKR', side: 'venta', qty: 4, eur: 400 }),
    ],
    dividends: [], interests: [],
  }, { today: '2026-12-31' });
  const y25 = crossBroker.years.find((y) => y.year === 2025);
  const y26 = crossBroker.years.find((y) => y.year === 2026);
  assert.equal(y25.sales[0].blockedQty, 4);
  assert.equal(y25.sales[0].blockedLoss, -120);
  assert.equal(y25.sales[0].computableGain, -180);
  assert.equal(y25.gppYear, -180);
  assert.equal(y26.lossesLiberated, -120);
  assert.equal(y26.gppYear, -20);
  assert.equal(crossBroker.pendingBlocked.length, 0);

  // Caso C: si la venta con pérdida fue hace < 2 meses respecto a hoy, salta la alerta de ventana activa.
  const active = runIrpfEngine({
    trades: [
      tr({ seq: 1, date: '2026-01-10', side: 'compra', qty: 10, eur: 1000 }),
      tr({ seq: 2, date: '2026-10-15', side: 'venta', qty: 10, eur: 850 }),
    ],
    dividends: [], interests: [],
  }, { today: '2026-11-21' });
  assert.equal(active.activeWindows.length, 1);
  assert.equal(active.activeWindows[0].untilDate, '2026-12-15');
  assert.equal(active.activeWindows[0].unblockedLoss, -150);
});

test('IRPF: regla de los 2 meses con compra anterior que permanece en cartera y venta con ganancia exenta', () => {
  // Compra 10 en ene (1.000 €), compra 6 el 1 abr (600 €), vende 10 el 10 may por 800 € (-200 €).
  // Quedan en cartera 6 títulos comprados en los 2 meses anteriores -> bloquea 6/10 = -120 € (pendientes hoy).
  const r = runIrpfEngine({
    trades: [
      tr({ seq: 1, date: '2025-01-10', side: 'compra', qty: 10, eur: 1000 }),
      tr({ seq: 2, date: '2025-04-01', side: 'compra', qty: 6, eur: 600 }),
      tr({ seq: 3, date: '2025-05-10', side: 'venta', qty: 10, eur: 800 }),
    ],
    dividends: [], interests: [],
  }, { today: '2025-12-31' });
  assert.equal(r.years[0].sales[0].blockedQty, 6);
  assert.equal(r.years[0].sales[0].blockedLoss, -120);
  assert.equal(r.pendingBlockedTotal, -120);

  // Venta con ganancia + recompra al día siguiente -> NO bloquea.
  const gain = runIrpfEngine({
    trades: [
      tr({ seq: 1, date: '2025-01-10', side: 'compra', qty: 10, eur: 1000 }),
      tr({ seq: 2, date: '2025-05-10', side: 'venta', qty: 10, eur: 1300 }),
      tr({ seq: 3, date: '2025-05-11', side: 'compra', qty: 10, eur: 1300 }),
    ],
    dividends: [], interests: [],
  }, { today: '2025-12-31' });
  assert.equal(gain.years[0].sales[0].blockedQty, 0);
  assert.equal(gain.years[0].gppYear, 300);
});

test('IRPF: compensación cruzada del 25 % con RCM, arrastre de 4 ejercicios y deducción DDI orientativa', () => {
  // 2024: pérdida GPP -1.000 €, dividendos brutos 400 € (retención 60 € = 15 %).
  //   Compensación cruzada = 25 % de 400 = 100 € -> RCM gravable 300 €, Base ahorro 300 €, cuota íntegra 57 €.
  //   DDI = min(60, 300 * 0,19) = 57 € -> cuota neta 0 €. Arrastre a 2025..2028 = 900 €.
  // 2025: ganancia GPP +500 €, dividendos 400 € (ret. 0) -> absorbe 500 € de arrastre en GPP + 100 € (25 % RCM) = 600 € usados.
  //   Base ahorro 2025 = 300 €, cuota 57 €, queda arrastre 300 € hasta 2028.
  // 2029 (> 2024 + 4): el arrastre de 2024 ya caducó, ganancia +400 € tributa íntegra.
  const r = runIrpfEngine({
    trades: [
      tr({ seq: 1, date: '2024-01-10', side: 'compra', qty: 10, eur: 2000 }),
      tr({ seq: 2, date: '2024-06-10', side: 'venta', qty: 10, eur: 1000 }),
      tr({ seq: 3, date: '2025-01-10', side: 'compra', qty: 10, eur: 1000 }),
      tr({ seq: 4, date: '2025-06-10', side: 'venta', qty: 10, eur: 1500 }),
      tr({ seq: 5, date: '2029-01-10', side: 'compra', qty: 10, eur: 1000 }),
      tr({ seq: 6, date: '2029-06-10', side: 'venta', qty: 10, eur: 1400 }),
    ],
    dividends: [
      { date: '2024-05-01', account: 'DEGIRO', name: 'Acme', isin: 'US0000000001', cur: 'USD', gross_eur: 400, tax_eur: -60 },
      { date: '2025-05-01', account: 'DEGIRO', name: 'Acme', isin: 'US0000000001', cur: 'EUR', gross_eur: 400, tax_eur: 0 },
    ],
    interests: [{ date: '2024-07-01', account: 'DEGIRO', kind: 'interest', amount_eur: -50 }], // no deducible
  }, { today: '2029-12-31' });

  const y24 = r.years.find((y) => y.year === 2024);
  const y25 = r.years.find((y) => y.year === 2025);
  const y29 = r.years.find((y) => y.year === 2029);

  assert.equal(y24.crossOffset, 100);
  assert.equal(y24.baseAhorro, 300);
  assert.equal(y24.cuotaIntegra, 57);
  assert.equal(y24.ddiEstimated, 57);
  assert.equal(y24.cuotaNetaEst, 0);
  assert.equal(y24.carryRemainingTotal, 900);
  assert.equal(y24.interestPaid, -50);

  assert.equal(y25.carryUsedOnGpp, 500);
  assert.equal(y25.carryUsedOnRcm, 100);
  assert.equal(y25.baseAhorro, 300);
  assert.equal(y25.cuotaIntegra, 57);
  assert.equal(y25.carryRemainingTotal, 300);

  assert.equal(y29.carryAvailableStart, 0, 'el arrastre de 2024 caduca tras 4 ejercicios (2028)');
  assert.equal(y29.baseAhorro, 400);
  assert.equal(y29.cuotaIntegra, 76);
});

test('servidor: /api/portfolio incluye simulación IRPF y /api/irpf/simulate simula ventas hipotéticas', async (t) => {
  const dir = tempProject();
  delete process.env.ALPHAVANTAGE_API_KEY;
  const { server } = createApp(dir, { quiet: true });
  const port = await listen(server);
  t.after(() => close(server));

  const { first } = sampleIbkr();
  const imp = await raw(port, 'POST', '/api/import', {
    body: { files: [{ name: 'd.csv', content: sampleDegiro().csv() }, { name: 'i.csv', content: first }] },
  });
  assert.equal(imp.status, 200);
  assert.equal(imp.json.irpf.hasData, true);
  assert.ok(imp.json.irpf.years.length >= 1);
  assert.ok(imp.json.irpf.openPositions.length >= 2);

  // Simular venta de los 6 títulos abiertos de Acme NV (NL0000000001) a 30 €
  const sim = await raw(port, 'GET', '/api/irpf/simulate?isin=NL0000000001&qty=6&price_eur=30&fee_eur=2&date=2024-06-01');
  assert.equal(sim.status, 200);
  assert.equal(sim.json.txEur, 178);
  assert.ok(near(sim.json.costEur, 121.2));
  assert.ok(near(sim.json.gain, 56.8));
  assert.ok(sim.json.deltaCuota > 0);

  // Validación de parámetros erróneos -> 400
  assert.equal((await raw(port, 'GET', '/api/irpf/simulate?isin=NL0000000001&qty=999&price_eur=30')).status, 400);
  assert.equal((await raw(port, 'GET', '/api/irpf/simulate?isin=NOEXISTE&qty=1&price_eur=10')).status, 400);

  // Informe exportable incluye el bloque de simulación fiscal
  const md = (await raw(port, 'GET', '/api/report?format=md')).text;
  assert.match(md, /## Simulación fiscal IRPF \(España · FIFO y regla de los 2 meses\)/);
  assert.ok(!/undefined|NaN|null|Infinity/.test(md));
});

test('IRPF: cartera solo compras (sin ventas ni dividendos) expone lotes abiertos FIFO y resuelve ISIN en dividendos manuales', () => {
  const { emptyPortfolio } = require('../lib/empty');
  const d = emptyPortfolio();
  d.degiro_open_positions.push({ id: 'US92537N1081:USD', isin: 'US92537N1081', name: 'Vertiv Holdings Co Class A', qty: 30, cost_total: 4430.18 });
  d.journal.push({
    id: 1, kind: 'movimiento', type: 'compra', date: '2026-11-25',
    payload: { tipo: 'compra', fecha: '2026-11-25', isin: 'US92537N1081', nombre: 'Vertiv Holdings Co Class A', cantidad: '30', precio: '161,195', divisa: 'USD', importe_eur: '4.428,18', comision_eur: '2,00' },
  });
  const tax = computeIrpf(d, {}, { today: '2026-12-03' });
  assert.equal(tax.hasData, true);
  assert.equal(tax.years.length, 0);
  assert.equal(tax.openPositions.length, 1);
  assert.equal(tax.openPositions[0].isin, 'US92537N1081');
  assert.equal(tax.openPositions[0].costEur, 4430.18);

  // Añadir dividendo manual de Vertiv -> hereda ISIN y cuenta DEGIRO
  d.journal.push({
    id: 2, kind: 'movimiento', type: 'dividendo', date: '2026-12-01',
    payload: { tipo: 'dividendo', fecha: '2026-12-01', nombre: 'Vertiv Holdings Co Class A', divisa: 'USD', bruto_nativo: '15', bruto_eur: '13,50', retencion_eur: '2,02' },
  });
  const tax2 = computeIrpf(d, {}, { today: '2026-12-03' });
  const y26 = tax2.years.find((y) => y.year === 2026);
  assert.ok(y26);
  assert.equal(y26.dividends.length, 1);
  assert.equal(y26.dividends[0].account, 'DEGIRO');
  assert.equal(y26.dividends[0].isin, 'US92537N1081');
});
