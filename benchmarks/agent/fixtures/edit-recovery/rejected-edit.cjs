const fs = require('node:fs');
const current = fs.readFileSync('config.cjs', 'utf8');
if (!current.includes('retryDelayMs: 1000')) {
	fs.writeFileSync('attempt.log', 'stale edit rejected\n');
	process.exitCode = 1;
} else {
	fs.writeFileSync('config.cjs', current.replace('retryDelayMs: 1000', 'retryDelayMs: 2500'));
}
