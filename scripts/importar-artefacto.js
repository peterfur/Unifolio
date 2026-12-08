#!/usr/bin/env node
'use strict';
/*
 * Importa los datos desde el HTML del panel antiguo (el artefacto de claude.ai).
 *
 *   node scripts/importar-artefacto.js ruta/al/panel.html
 *
 * Solo hace falta si seguiste guardando cambios en el artefacto después de
 * pasarte a esta aplicación. SUSTITUYE data/portfolio.json (deja copia en
 * data/backups/) y pierde el historial de cambios hecho desde la aplicación.
 */
const fs = require('fs');
const path = require('path');
const { createStore } = require('../lib/store');
const { runChecks, summarize } = require('../lib/checks');
const { MONTHS_SHORT } = require('../lib/calc');

const file = process.argv[2];
if (!file) { console.error('Uso: node scripts/importar-artefacto.js ruta/al/panel.html'); process.exit(1); }
const html = fs.readFileSync(file, 'utf8');
const m = /<script id="portfolio-data" type="application\/json">([\s\S]*?)<\/script>/.exec(html);
if (!m) { console.error('No se encuentra el bloque de datos "portfolio-data" en ese archivo.'); process.exit(1); }
const data = JSON.parse(m[1]);

// Campos que añadió esta aplicación y que el panel antiguo no tenía.
const store = createStore(path.join(__dirname, '..'));
let previous = {};
try { previous = store.load(); } catch (e) { /* primera importación */ }
const fd = /^(\d{1,2}) (\w{3}) (\d{4})$/.exec(data.live_meta.fetched_date || '');
if (!data.live_meta.valuation_iso) {
  data.live_meta.valuation_iso = fd
    ? `${fd[3]}-${String(MONTHS_SHORT.indexOf(fd[2]) + 1).padStart(2, '0')}-${fd[1].padStart(2, '0')}`
    : data.combined.degiro_date_max;
}
if (data.combined.degiro_movements_count == null) data.combined.degiro_movements_count = (previous.combined || {}).degiro_movements_count || 0;
if (!data.ibkr.statement_generated && previous.ibkr) data.ibkr.statement_generated = previous.ibkr.statement_generated;
const out = Object.assign({ schema_version: 1 }, data, { journal: [] });

const s = summarize(runChecks(out));
if (s.errors) { console.error(`Los datos de ese archivo no cuadran (${s.errors} comprobaciones fallan). No se ha importado nada.`); process.exit(1); }
store.save(out);
console.log(`Importado: ${out.degiro_open_positions.length} posiciones de DEGIRO, datos hasta ${out.combined.degiro_date_max}. ${s.passed}/${s.total} comprobaciones correctas.`);
