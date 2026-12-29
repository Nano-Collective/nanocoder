import {tmpdir} from 'node:os';
import test from 'ava';
import {getConfigPath} from '@/config/platform-dirs';

// Guards the `require` entry in package.json's ava config: without it, specs
// write preferences, credentials and history into the developer's real config.
test('specs run against a temp config dir by default', t => {
	const configPath = getConfigPath();
	t.true(configPath.startsWith(tmpdir()), `got ${configPath}`);
});
