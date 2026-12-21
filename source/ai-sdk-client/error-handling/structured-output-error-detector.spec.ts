import test from 'ava';
import {isStructuredOutputRejection} from './structured-output-error-detector.js';

console.log('\nstructured-output-error-detector.spec.ts');

test('detects a direct response_format rejection', t => {
	t.true(
		isStructuredOutputRejection(
			new Error(
				'400 Bad Request: response_format type json_schema is not supported',
			),
		),
	);
});

test('detects the field in a response body', t => {
	const error = Object.assign(new Error('400 Bad Request'), {
		statusCode: 400,
		responseBody: JSON.stringify({
			error: {message: 'Unrecognized request argument: response_format'},
		}),
	});
	t.true(isStructuredOutputRejection(error));
});

test('checks streamed errors when the thrown error is empty', t => {
	t.true(
		isStructuredOutputRejection(
			new Error('No output generated'),
			[new Error('json_schema is not supported by this server')],
		),
	);
});

test('follows the error cause chain', t => {
	const cause = new Error('Unsupported parameter: response_format');
	t.true(isStructuredOutputRejection(new Error('wrapper', {cause})));
});

test('ignores unrelated failures', t => {
	t.false(isStructuredOutputRejection(new Error('Connection refused')));
	t.false(
		isStructuredOutputRejection(new Error('401 Unauthorized: invalid api key')),
	);
	t.false(isStructuredOutputRejection('not an error'));
});
