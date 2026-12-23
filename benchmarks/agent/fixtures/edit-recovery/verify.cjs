const assert = require('node:assert/strict');
assert.deepEqual(require('./config.cjs'), {retryDelayMs: 2500, maxAttempts: 3});
