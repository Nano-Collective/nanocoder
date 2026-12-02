import test from 'ava';
import {
	isOpenLLMProvider,
	OPENLLM_INSTALL_COMMAND,
	openLLMSignInHint,
	openLLMUnreachableHint,
} from './openllm-hints.js';

test('isOpenLLMProvider matches a local daemon URL only', t => {
	t.true(isOpenLLMProvider('my-gateway', 'http://127.0.0.1:8787/v1'));
	t.true(isOpenLLMProvider(undefined, 'http://localhost:8787/v1'));
	t.true(isOpenLLMProvider('OpenLLM', 'http://127.0.0.1:9000/v1'));
	t.false(isOpenLLMProvider('OpenLLM', 'https://www.openllm.sh/v1'));
	t.false(isOpenLLMProvider('OpenLLM'));
	t.false(isOpenLLMProvider('Ollama', 'http://127.0.0.1:11434/v1'));
});

test('openLLMSignInHint only matches OpenLLM login wording', t => {
	t.truthy(openLLMSignInHint('Run `openllm login` to continue'));
	t.is(openLLMSignInHint('Invalid API key'), undefined);
});

test('openLLMUnreachableHint distinguishes missing install from a stopped daemon', t => {
	t.is(
		openLLMUnreachableHint(() => true),
		'OpenLLM is not running. Run `openllm start`, then try again.',
	);
	t.is(
		openLLMUnreachableHint(() => false),
		`OpenLLM is not installed. Install it with \`${OPENLLM_INSTALL_COMMAND}\`, then run \`openllm login\`.`,
	);
});
