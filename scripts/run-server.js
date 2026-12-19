'use strict';

const path = require('path');
const os = require('os');
const { start } = require('../src/backend');

const dataDir = process.env.ALALAMIA_DATA_DIR || path.join(__dirname, '..', 'data');
const port = Number(process.env.ALALAMIA_PORT || 4711);

start({ dataDir, port }).then(({ address }) => {
  const addresses = Object.values(os.networkInterfaces()).flat()
    .filter((item) => item && item.family === 'IPv4' && !item.internal)
    .map((item) => `http://${item.address}:${address.port}`);
  console.log(`Alalamia backend listening on ${process.env.ALALAMIA_HOST || '0.0.0.0'}:${address.port}`);
  console.log(`Local URL: http://127.0.0.1:${address.port}`);
  if (addresses.length) console.log(`LAN URLs: ${addresses.join(', ')}`);
  console.log(`Data directory: ${dataDir}`);
}).catch((error) => {
  console.error('Failed to start backend:', error);
  process.exit(1);
});
