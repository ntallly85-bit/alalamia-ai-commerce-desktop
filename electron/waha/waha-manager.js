'use strict';

/**
 * Electron entry re-export. The WAHA lifecycle now lives in the backend
 * (src/backend/services/waha-manager.js) so QR pairing works headless on
 * Termux as well as under Electron; this shim keeps the old require path
 * working for electron/main.js.
 */

module.exports = require('../../src/backend/services/waha-manager');
