'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { tempProject, near } = require('./helpers');
const { parseCsv, detectDelimiter } = require('../lib/csv');
const brokers = require('../lib/brokers');
const irpf = require('../lib/irpf');
const { createApp } = require('../server');
const { emptyPortfolio } = require('../lib/empty');
const { sampleDegiro } = require('./extractos');

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}
function close(server) { return new Promise((resolve) => server.close(resolve)); }
function req(port, method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const payload = body != null ? JSON.stringify(body) : null;
    const headers = payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {};
    const r = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (e) { /* no json */ }
        resolve({ status: res.statusCode, text, json });
      });
    });
    r.on('error', reject);
    if (payload) r.write(payload);
    r.end();
  });
}

/* ============ CSV delimiter detection ============ */

test('CSV: detecta coma, punto y coma y tabulador automáticamente', () => {
  assert.equal(detectDelimiter('Date,Type,Amount\n2025-01-01,Buy,100\n'), ',');
  assert.equal(detectDelimiter('Fecha;Tipo;Importe\n01/01/2025;Compra;100,50\n'), ';');
  assert.equal(detectDelimiter('Date\tType\tAmount\n2025-01-01\tBuy\t100\n'), '\t');
  const rows = parseCsv('Fecha;Importe\n01/01/2025;"1.234,56"\n', { delimiter: 'auto' });
  assert.deepEqual(rows, [['Fecha', 'Importe'], ['01/01/2025', '1.234,56']]);
});

/* ============ Trading 212 ============ */

const T212_CSV = [
  'Action,Time,ISIN,Ticker,Name,No. of shares,Price / share,Currency (Price / share),Exchange rate,Result,Currency (Result),Total,Currency (Total),Withholding tax,Currency (Withholding tax),Currency conversion fee,Currency (Currency conversion fee),ID,Notes',
  'Deposit,2025-01-10 09:00:00,,,,,,,,,,1000.00,EUR,,,,,,DEP1,Bank transfer',
  'Market buy,2025-01-12 14:30:00,US0378331005,AAPL,Apple Inc.,2,200.00,USD,1.10,,,365.45,EUR,,,1.82,EUR,ORD1,',
  'Dividend (Ordinary),2025-05-15 10:00:00,US0378331005,AAPL,Apple Inc.,2,0.25,USD,1.10,,,0.39,EUR,0.075,USD,,,DIV1,',
  'Interest on cash,2025-06-01 00:00:00,,,,,,,,,,4.20,EUR,,,,,,INT1,',
  'Currency conversion,2025-06-02 00:00:00,,,,,,,,,,100.00,EUR,,,,,,FX1,',
  'Market sell,2025-08-20 15:00:00,US0378331005,AAPL,Apple Inc.,1,230.00,USD,1.10,27.27,EUR,208.09,EUR,,,1.00,EUR,ORD2,',
].join('\n') + '\n';

test('Trading 212: detección automática, columnas dinámicas, comisiones FX y deduplicación', () => {
  const p = brokers.parseBrokerCsv(T212_CSV, 'trading212-2025.csv');
  assert.equal(p.needsMapping, false);
  assert.equal(p.brokerId, 'trading212');
  assert.equal(p.brokerName, 'Trading 212');
  assert.equal(p.events.length, 5); // Deposit, Buy, Div, Interest, Sell (Currency conversion omitida)

  const m1 = brokers.mergeBrokerLedger(brokers.emptyExtraLedgers(), p.brokerId, p.brokerName, p.preset, p.events);
  assert.equal(m1.added, 5);
  assert.equal(m1.duplicates, 0);
  const m2 = brokers.mergeBrokerLedger(m1.ledgers, p.brokerId, p.brokerName, p.preset, p.events);
  assert.equal(m2.added, 0);
  assert.equal(m2.duplicates, 5);

  const d = brokers.deriveBroker(m1.ledgers.brokers.trading212, null);
  assert.equal(d.broker.contributions, 1000);
  assert.equal(d.broker.positions.length, 1);
  assert.equal(d.broker.positions[0].isin, 'US0378331005');
  assert.equal(d.broker.positions[0].qty, 1);
  assert.ok(near(d.broker.positions[0].cost_total, 182.73, 0.02));
  assert.equal(d.broker.realized.length, 1);
  assert.ok(near(d.broker.realized[0].pl, 208.09 - 182.73, 0.02));
  assert.ok(d.broker.div_gross > 0.44 && d.broker.div_tax < 0);
  assert.equal(d.broker.interest, 4.2);
});

/* ============ Trade Republic (app nativa + pytr) ============ */

const TR_PYTR_CSV = [
  'Date;Type;Value;Note;ISIN;Shares;Fees;Taxes',
  '2025-02-01;Deposit;500,00;SEPA transferencia;;;;',
  '2025-02-02;Savings Plan;-200,00;iShares Core MSCI World;IE00B4L5Y983;2,0000;0,00;0,00',
  '2025-03-01;Card;-14,50;Supermercado;;;;',
  '2025-03-01;Saveback;1,50;Saveback;;;;',
  '2025-04-01;Interest;2,50;Interés efectivo;;;;0,48',
  '2025-06-15;Dividend;8,50;Microsoft Corp;US5949181045;0;0,00;1,50',
].join('\n') + '\n';

test('Trade Republic (pytr ;): detecta, filtra tarjeta/saveback y reconstruye posiciones', () => {
  const p = brokers.parseBrokerCsv(TR_PYTR_CSV, 'account_transactions.csv');
  assert.equal(p.needsMapping, false);
  assert.equal(p.brokerId, 'traderepublic');
  assert.equal(p.events.length, 4); // Deposit, Savings Plan, Interest, Dividend (Card & Saveback omitidas)
  assert.ok(p.warnings.some((w) => /omitida/.test(w)));

  const m = brokers.mergeBrokerLedger(brokers.emptyExtraLedgers(), p.brokerId, p.brokerName, p.preset, p.events);
  const d = brokers.deriveBroker(m.ledgers.brokers.traderepublic, null);
  assert.equal(d.broker.contributions, 500);
  assert.equal(d.broker.positions.length, 1);
  assert.equal(d.broker.positions[0].isin, 'IE00B4L5Y983');
  assert.equal(d.broker.positions[0].qty, 2);
  assert.equal(d.broker.positions[0].cost_total, 200);
  assert.equal(d.broker.div_gross, 10); // 8.50 neto + 1.50 retención
  assert.equal(d.broker.div_tax, -1.5);
  assert.equal(d.broker.div_net, 8.5);
});

/* ============ MyInvestor (Inversis) ============ */

const MYINV_CSV = [
  'Fecha Operación;Nº Operación;Tipo Operación;ISIN;Descripción;Participaciones;Precio Neto;Importe Neto;Divisa;Comisión',
  '15/01/2025;OP-001;Suscripción;IE00B03HD191;Vanguard Global Stock Index Fund;10,0000;45,50;455,00;EUR;0,00',
  '10/06/2025;OP-002;Traspaso salida;IE00B03HD191;Vanguard Global Stock Index Fund;4,0000;50,00;200,00;EUR;0,00',
  '12/06/2025;OP-003;Traspaso entrada;IE00BYX5NX33;Fidelity MSCI World Index Fund;12,5000;16,00;200,00;EUR;0,00',
  '20/09/2025;OP-004;Reembolso;IE00B03HD191;Vanguard Global Stock Index Fund;2,0000;52,00;104,00;EUR;0,00',
].join('\n') + '\n';

test('MyInvestor (Inversis): fechas DD/MM/AAAA, decimales españoles, traspasos sin tributar y aportaciones inferidas', () => {
  const p = brokers.parseBrokerCsv(MYINV_CSV, 'myinvestor-operaciones.csv');
  assert.equal(p.needsMapping, false);
  assert.equal(p.brokerId, 'myinvestor');
  assert.equal(p.events.length, 4);
  assert.ok(p.warnings.some((w) => /traspasos de fondos/.test(w)));

  const m = brokers.mergeBrokerLedger(brokers.emptyExtraLedgers(), p.brokerId, p.brokerName, p.preset, p.events);
  const d = brokers.deriveBroker(m.ledgers.brokers.myinvestor, null);
  assert.equal(d.broker.cashflows_inferred, true);
  assert.equal(d.broker.positions.length, 2);
  // Vanguard: 10 - 4 (traspaso) - 2 (reembolso) = 4 participaciones
  const vg = d.broker.positions.find((x) => x.isin === 'IE00B03HD191');
  assert.equal(vg.qty, 4);
  // Solo el reembolso genera resultado realizado (2 * 52 - 2 * 45.5 = +13 €); el traspaso NO
  assert.equal(d.broker.realized.length, 1);
  assert.ok(near(d.broker.realized[0].pl, 13, 0.02));
  // Y en IRPF solo salen 1 suscripción y 1 reembolso (los traspasos no tributan como venta)
  assert.equal(d.trades.filter((t) => t.side === 'venta').length, 1);
});

/* ============ OpenBrokerCSV + Smart Mapping ============ */

test('OpenBrokerCSV se detecta automáticamente y Smart Mapping mapea CSV desconocidos', () => {
  const ob = brokers.parseBrokerCsv(brokers.GENERIC_CSV_TEMPLATE, 'plantilla.csv');
  assert.equal(ob.needsMapping, false);
  assert.equal(ob.events.length, 3);

  const customCsv = [
    'Dia,Movimiento,Codigo,Empresa,Unidades,Cotizacion,Euros',
    '2025-03-10,Compra,US02079K3059,Alphabet Inc,5,160.00,740.00',
  ].join('\n') + '\n';
  const step1 = brokers.parseBrokerCsv(customCsv, 'mi-banco.csv');
  assert.equal(step1.needsMapping, true);
  assert.equal(step1.headers.length, 7);
  assert.equal(step1.sampleRows.length, 1);

  const step2 = brokers.parseBrokerCsv(customCsv, 'mi-banco.csv', {
    brokerName: 'Revolut',
    columns: { date: 0, type: 1, isin: 2, name: 3, qty: 4, price: 5, total_eur: 6 },
  });
  assert.equal(step2.needsMapping, false);
  assert.equal(step2.brokerId, 'revolut');
  assert.equal(step2.brokerName, 'Revolut');
  assert.equal(step2.events.length, 1);
  assert.equal(step2.events[0].isin, 'US02079K3059');
});

/* ============ Flujo completo en servidor: multibroker + precios + IRPF cruzado + informe + deshacer ============ */

test('servidor: importa Trading 212 + Trade Republic + MyInvestor + DEGIRO, actualiza precios, calcula IRPF FIFO cruzado y deshace', async (t) => {
  const dir = tempProject();
  fs.writeFileSync(path.join(dir, 'data', 'portfolio.json'), JSON.stringify(emptyPortfolio(), null, 2) + '\n');
  const { server } = createApp(dir, { quiet: true });
  const port = await listen(server);
  t.after(() => close(server));

  // 1. Descarga de plantilla CSV
  const tpl = await req(port, 'GET', '/api/import/template');
  assert.equal(tpl.status, 200);
  assert.match(tpl.text, /^Date,Ticker,ISIN,Name,Type,Currency,Quantity,Price,Total,Fee,Tax/);

  // 2. Importar 3 brókers adicionales a la vez + comprobar 0 errores de coherencia
  const files = [
    { name: 't212.csv', content: T212_CSV },
    { name: 'account_transactions.csv', content: TR_PYTR_CSV },
    { name: 'myinvestor.csv', content: MYINV_CSV },
  ];
  const prev = await req(port, 'POST', '/api/import/preview', { files });
  assert.equal(prev.status, 200);
  assert.equal(prev.json.needsMapping, false);
  assert.deepEqual(prev.json.blocking, []);
  assert.equal(prev.json.files.length, 3);

  const imp = await req(port, 'POST', '/api/import', { files });
  assert.equal(imp.status, 200);
  assert.equal(imp.json.checksSummary.errors, 0);
  assert.deepEqual(imp.json.status.brokers.extra.sort(), ['myinvestor', 'traderepublic', 'trading212']);
  assert.equal(fs.existsSync(path.join(dir, 'data', 'brokers-movimientos.json')), true);

  // 3. Actualizar precios de mercado de posiciones en brókers adicionales
  const upd = await req(port, 'POST', '/api/prices', {
    fx: { USD: 1.08 },
    prices: [
      { broker: 'trading212', id: 'US0378331005:USD', isin: 'US0378331005', price: 250, cur: 'USD', auto: false },
      { broker: 'traderepublic', id: 'IE00B4L5Y983:EUR', isin: 'IE00B4L5Y983', price: 110, cur: 'EUR', auto: false },
    ],
  });
  assert.equal(upd.status, 200, JSON.stringify(upd.json));
  assert.equal(upd.json.checksSummary.errors, 0);
  assert.equal(upd.json.data.extra_brokers.traderepublic.positions[0].live_value_eur, 220);

  // 4. Regla de los 2 meses cruzada entre DEGIRO y Trading 212 (mismo ISIN NL0000000001)
  const deg = sampleDegiro()
    .trade('2025-05-01', '10:00', 'Venta', 'ACME NV', 'NL0000000001', 'Acme NV', 'EUR', [[6, 15]], 1, 'o-loss');
  const t212Rebuy = [
    'Action,Time,ISIN,Ticker,Name,No. of shares,Price / share,Currency (Price / share),Exchange rate,Total,Currency (Total),ID',
    'Market buy,2025-05-20 11:00:00,NL0000000001,ACME,Acme NV,6,15.50,EUR,1,93.00,EUR,ORD-REBUY',
  ].join('\n') + '\n';
  const crossImp = await req(port, 'POST', '/api/import', {
    files: [
      { name: 'degiro.csv', content: deg.csv() },
      { name: 't212-rebuy.csv', content: t212Rebuy },
    ],
  });
  assert.equal(crossImp.status, 200);
  assert.equal(crossImp.json.checksSummary.errors, 0);
  const y2025 = crossImp.json.irpf.years.find((y) => y.year === 2025);
  assert.ok(y2025, 'debe existir el ejercicio fiscal 2025');
  const acmeSale = y2025.sales.find((s) => s.isin === 'NL0000000001');
  assert.ok(acmeSale, 'debe aparecer la venta con pérdida de Acme en DEGIRO');
  assert.equal(acmeSale.blockedQty, 6, 'la recompra en Trading 212 a los 19 días bloquea la pérdida de DEGIRO');
  assert.equal(acmeSale.triggers[0].account, 'Trading 212');

  // 5. Informe Markdown incluye todas las cuentas
  const rep = await req(port, 'GET', '/api/report?format=md');
  assert.equal(rep.status, 200);
  assert.match(rep.text, /Trading 212/);
  assert.match(rep.text, /Trade Republic/);
  assert.match(rep.text, /MyInvestor/);

  // 6. Smart Mapping vía API: primero devuelve needsMapping=true, luego importa con mappings
  const unknownCsv = 'Dia,Tipo,ISIN,Nombre,Cant,Precio,Total\n2025-07-01,Compra,ES0113900J37,Banco Santander,100,4.50,450.00\n';
  const smPrev = await req(port, 'POST', '/api/import/preview', { files: [{ name: 'r4.csv', content: unknownCsv }] });
  assert.equal(smPrev.status, 200);
  assert.equal(smPrev.json.needsMapping, true);
  assert.equal(smPrev.json.unmappedFiles.length, 1);

  const smImp = await req(port, 'POST', '/api/import', {
    files: [{ name: 'r4.csv', content: unknownCsv }],
    mappings: { 0: { brokerName: 'Renta 4', columns: { date: 0, type: 1, isin: 2, name: 3, qty: 4, price: 5, total_eur: 6 } } },
  });
  assert.equal(smImp.status, 200, JSON.stringify(smImp.json));
  assert.equal(smImp.json.checksSummary.errors, 0);
  assert.ok(smImp.json.data.extra_brokers.renta_4);

  // 7. Deshacer revierte la última importación y sus libros
  const undo = await req(port, 'POST', '/api/undo', {});
  assert.equal(undo.status, 200);
  assert.equal(undo.json.data.extra_brokers.renta_4, undefined);
});
