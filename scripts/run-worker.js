'use strict';

const path = require('path');
const { start } = require('../src/backend');

const dataDir = process.env.ALALAMIA_DATA_DIR || path.join(__dirname, '..', 'data');
const port = Number(process.env.ALALAMIA_WORKER_PORT || process.env.ALALAMIA_PORT || 4712);

start({ dataDir, port, backgroundEnabled: true }).then(({ address }) => {
  console.log(`Alalamia Scheduler/Queue Worker listening on http://127.0.0.1:${address.port}`);
  console.log(`Data directory: ${dataDir}`);
  console.log('No Electron window is required; external sending remains disabled by application policy.');
}).catch((error) => {
  console.error('Failed to start Scheduler/Queue Worker:', error);
  process.exit(1);
});
