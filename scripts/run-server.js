'use strict';

const path = require('path');
const { start } = require('../src/backend');

const dataDir = process.env.ALALAMIA_DATA_DIR || path.join(__dirname, '..', 'data');
const port = Number(process.env.ALALAMIA_PORT || 4711);

start({ dataDir, port }).then(({ address }) => {
  console.log(`Alalamia backend listening on http://127.0.0.1:${address.port}`);
  console.log(`Data directory: ${dataDir}`);
}).catch((error) => {
  console.error('Failed to start backend:', error);
  process.exit(1);
});
