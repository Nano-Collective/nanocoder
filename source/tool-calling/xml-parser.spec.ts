import test from 'ava';
import {XMLToolCallParser} from './xml-parser';

console.log(`\nxml-parser.spec.ts`);

// Basic parsing tests
test('parseToolCalls - parses simple tool call', t => {
	const content = '<read_file><path>/test/file.txt</path></read_file>';
	const result = XMLToolCallParser.parseToolCalls(content);

	t.is(result.length, 1);
	t.is(result[0].toolName, 'read_file');
	t.deepEqual(result[0].parameters, {path: '/test/file.txt'});
});

test('parseToolCalls - parses multiple parameters', t => {
	const content =
		'<create_file><path>/test/new.txt</path><content>Hello World</content><mode>0644</mode></create_file>';
	const result = XMLToolCallParser.parseToolCalls(content);

	t.is(result.length, 1);
	t.is(result[0].toolName, 'create_file');
	t.deepEqual(result[0].parameters, {
		path: '/test/new.txt',
		content: 'Hello World',
		mode: '0644',
	});
});

test('parseToolCalls - parses multiple tool calls', t => {
	const content = `<read_file><path>/test/file1.txt</path></read_file>
<read_file><path>/test/file2.txt</path></read_file>`;
	const result = XMLToolCallParser.parseToolCalls(content);

	t.is(result.length, 2);
	t.is(result[0].toolName, 'read_file');
	t.deepEqual(result[0].parameters, {path: '/test/file1.txt'});
	t.is(result[1].toolName, 'read_file');
	t.deepEqual(result[1].parameters, {path: '/test/file2.txt'});
});

test('parseToolCalls - handles empty parameters', t => {
	const content = '<list_files></list_files>';
	const result = XMLToolCallParser.parseToolCalls(content);

	t.is(result.length, 1);
	t.is(result[0].toolName, 'list_files');
	t.deepEqual(result[0].parameters, {});
});

test('parseToolCalls - handles empty parameter values', t => {
	const content = '<search><query></query><path>/test</path></search>';
	const result = XMLToolCallParser.parseToolCalls(content);

	t.is(result.length, 1);
	t.is(result[0].toolName, 'search');
	t.deepEqual(result[0].parameters, {query: '', path: '/test'});
});

test('parseToolCalls - keeps bash command containing =', t => {
	const content =
		'<execute_bash><command>FOO=1 echo hi</command></execute_bash>';
	const result = XMLToolCallParser.parseToolCalls(content);

	t.is(result.length, 1);
	t.is(result[0].toolName, 'execute_bash');
	t.deepEqual(result[0].parameters, {command: 'FOO=1 echo hi'});
});

test('parseToolCalls - keeps string_replace with = in old_str and new_str', t => {
	const content =
		'<string_replace><path>a.ts</path><old_str>const x = 1;</old_str><new_str>const x = 2;</new_str></string_replace>';
	const result = XMLToolCallParser.parseToolCalls(content);

	t.is(result.length, 1);
	t.is(result[0].toolName, 'string_replace');
	t.deepEqual(result[0].parameters, {
		path: 'a.ts',
		old_str: 'const x = 1;',
		new_str: 'const x = 2;',
	});
});

test('parseToolCalls - keeps comparison operators like == and <= in values', t => {
	const content =
		'<string_replace><path>a.ts</path><old_str>if (a == b && c <= d) {}</old_str><new_str>if (a === b) {}</new_str></string_replace>';
	const result = XMLToolCallParser.parseToolCalls(content);

	t.is(result.length, 1);
	t.is(result[0].parameters.old_str, 'if (a == b && c <= d) {}');
	t.is(result[0].parameters.new_str, 'if (a === b) {}');
});

test('parseToolCalls - a code fence inside a call stays part of its argument', t => {
	const markdown = '# Setup\n\n```bash\nFOO=1 make\n```';
	const content = `<write_file><path>README.md</path><content>${markdown}</content></write_file>`;
	const result = XMLToolCallParser.parseToolCalls(content);

	t.is(result.length, 1);
	t.is(result[0].toolName, 'write_file');
	t.deepEqual(result[0].parameters, {path: 'README.md', content: markdown});
});

test('parseToolCalls - still unwraps a fenced call inside a generic wrapper tag', t => {
	const fenced = '```xml\n<read_file><path>a.ts</path></read_file>\n```';
	for (const content of [
		`<response>Reading a.ts:\n${fenced}\n</response>`,
		`<response><tool_call>Reading a.ts:\n${fenced}\n</tool_call></response>`,
	]) {
		const result = XMLToolCallParser.parseToolCalls(content);

		t.is(result.length, 1, content);
		t.is(result[0].toolName, 'read_file');
		t.deepEqual(result[0].parameters, {path: 'a.ts'});
	}
});

test('parseToolCalls - finds a leading call inside a wrapper before a code fence', t => {
	const content = `<response><read_file><path>a.ts</path></read_file>

Here is the relevant code:

\`\`\`javascript
const x = 1;
\`\`\`
</response>`;
	const result = XMLToolCallParser.parseToolCalls(content);

	t.is(result.length, 1);
	t.is(result[0].toolName, 'read_file');
	t.deepEqual(result[0].parameters, {path: 'a.ts'});
});

test('parseToolCalls - keeps a leading call before a plain fenced code example', t => {
	const content = `<read_file><path>src/app.ts</path></read_file>

Here is the relevant code:

\`\`\`js
const x = 1;
\`\`\``;
	const result = XMLToolCallParser.parseToolCalls(content);

	t.is(result.length, 1);
	t.is(result[0].toolName, 'read_file');
	t.deepEqual(result[0].parameters, {path: 'src/app.ts'});
});

test('parseToolCalls - still rejects <parameter=name> attribute syntax', t => {
	for (const content of [
		'<read_file><parameter=path>/test.txt</parameter></read_file>',
		'<read_file><parameter =path>/test.txt</parameter></read_file>',
		'<read_file><Parameter=path>/test.txt</Parameter></read_file>',
		'<read_file><path>a.ts</path><parameter=other>value</parameter></read_file>',
		'<read_file><function=read_file>{"path":"a.ts"}</function></read_file>',
	]) {
		t.is(XMLToolCallParser.parseToolCalls(content).length, 0, content);
	}
});

test('parseToolCalls - still rejects attribute syntax on named parameter tags', t => {
	for (const content of [
		'<read_file><path=a.ts>x</path></read_file>',
		'<execute_bash><command=ls></command></execute_bash>',
	]) {
		t.is(XMLToolCallParser.parseToolCalls(content).length, 0, content);
	}
});

test('parseToolCalls - still rejects = in text between parameters', t => {
	for (const content of [
		'<read_file>path=a.ts</read_file>',
		'<read_file><path>a.ts</path> start_line=5</read_file>',
	]) {
		t.is(XMLToolCallParser.parseToolCalls(content).length, 0, content);
	}
});

test('parseToolCalls - preserves attribute-style tag examples inside parameter values', t => {
	for (const example of [
		'<function=read_file>{"path":"a.ts"}</function>',
		'<parameter=path>a.ts</parameter>',
		'<Parameter =path>a.ts</Parameter>',
	]) {
		const content = `<write_file><path>docs.md</path><content>${example}</content></write_file>`;

		t.deepEqual(XMLToolCallParser.parseToolCalls(content), [
			{
				toolName: 'write_file',
				parameters: {path: 'docs.md', content: example},
			},
		]);
	}
});

// JSON parameter tests
test('parseToolCalls - parses JSON array parameters', t => {
	const content =
		'<batch_read><files>["file1.txt", "file2.txt", "file3.txt"]</files></batch_read>';
	const result = XMLToolCallParser.parseToolCalls(content);

	t.is(result.length, 1);
	t.is(result[0].toolName, 'batch_read');
	t.deepEqual(result[0].parameters, {
		files: ['file1.txt', 'file2.txt', 'file3.txt'],
	});
});

test('parseToolCalls - parses JSON object parameters', t => {
	const content =
		'<configure><options>{"timeout": 5000, "retries": 3}</options></configure>';
	const result = XMLToolCallParser.parseToolCalls(content);

	t.is(result.length, 1);
	t.is(result[0].toolName, 'configure');
	t.deepEqual(result[0].parameters, {
		options: {timeout: 5000, retries: 3},
	});
});

test('parseToolCalls - parses JSON boolean parameters', t => {
	const content =
		'<set_flag><enabled>true</enabled><verbose>false</verbose></set_flag>';
	const result = XMLToolCallParser.parseToolCalls(content);

	t.is(result.length, 1);
	t.is(result[0].toolName, 'set_flag');
	t.deepEqual(result[0].parameters, {enabled: true, verbose: false});
});

test('parseToolCalls - parses JSON number parameters', t => {
	const content = '<calculate><x>42</x><y>3.14</y><z>-10</z></calculate>';
	const result = XMLToolCallParser.parseToolCalls(content);

	t.is(result.length, 1);
	t.is(result[0].toolName, 'calculate');
	t.deepEqual(result[0].parameters, {x: 42, y: 3.14, z: -10});
});

test('parseToolCalls - preserves JSON-looking string parameters with schemas', t => {
	const content = `<write_file><path>f</path><content>
{
  "name": "x",
  "version": "1.0.0"
}
</content></write_file>`;
	const result = XMLToolCallParser.parseToolCalls(content, {
		write_file: {
			type: 'object',
			properties: {
				path: {type: 'string'},
				content: {type: 'string'},
			},
		},
	});

	t.is(result[0].parameters.path, 'f');
	t.is(
		result[0].parameters.content,
		'{\n  "name": "x",\n  "version": "1.0.0"\n}',
	);
});

test('parseToolCalls - removes one wrapping newline from multiline string parameters', t => {
	const lfResult = XMLToolCallParser.parseToolCalls(
		'<write_file><path>a.ts</path><content>\nline 1\nline 2\n</content></write_file>',
		{
			write_file: {
				type: 'object',
				properties: {
					path: {type: 'string'},
					content: {type: 'string'},
				},
			},
		},
	);
	t.is(lfResult[0].parameters.content, 'line 1\nline 2');

	const crlfResult = XMLToolCallParser.parseToolCalls(
		'<write_file><path>a.ts</path><content>\r\nline 1\r\nline 2\r\n</content></write_file>',
		{
			write_file: {
				type: 'object',
				properties: {
					path: {type: 'string'},
					content: {type: 'string'},
				},
			},
		},
	);
	t.is(crlfResult[0].parameters.content, 'line 1\r\nline 2');
});

test('parseToolCalls - preserves internal newlines and surrounding spaces in string parameters', t => {
	const result = XMLToolCallParser.parseToolCalls(
		'<write_file><path>\n  src/a.ts  \n</path><content>\nline 1\n\n  line 3  \n</content></write_file>',
		{
			write_file: {
				type: 'object',
				properties: {
					path: {type: 'string'},
					content: {type: 'string'},
				},
			},
		},
	);

	t.is(result[0].parameters.path, 'src/a.ts');
	t.is(result[0].parameters.content, 'line 1\n\n  line 3  ');
});

test('parseToolCalls - removes exactly one wrapping newline from free text', t => {
	const result = XMLToolCallParser.parseToolCalls(
		'<write_file><path>a.ts</path><content>\n\nline 1\n\n</content></write_file>',
		{
			write_file: {
				type: 'object',
				properties: {
					path: {type: 'string'},
					content: {type: 'string'},
				},
			},
		},
	);

	t.is(result[0].parameters.content, '\nline 1\n');
});

test('parseToolCalls - preserves JSON-looking string values as strings', t => {
	const result = XMLToolCallParser.parseToolCalls(
		'<test><object>\n{"name":"x"}\n</object><array>\n[1,2]\n</array><null_value>\nnull\n</null_value><number>\n42\n</number></test>',
		{
			test: {
				type: 'object',
				properties: {
					object: {type: 'string'},
					array: {type: 'string'},
					null_value: {type: 'string'},
					number: {type: 'string'},
				},
			},
		},
	);

	t.deepEqual(result[0].parameters, {
		object: '{"name":"x"}',
		array: '[1,2]',
		null_value: 'null',
		number: '42',
	});
});

test('parseToolCalls - preserves string scalar and multiline values with schemas', t => {
	const content =
		'<string_replace><path>f</path><old_str> null\n1.0\n1e3 </old_str><new_str>[1,\n 2]</new_str></string_replace>';
	const result = XMLToolCallParser.parseToolCalls(content, {
		string_replace: {
			type: 'object',
			properties: {
				path: {type: 'string'},
				old_str: {type: 'string'},
				new_str: {type: 'string'},
			},
		},
	});

	t.deepEqual(result[0].parameters, {
		path: 'f',
		old_str: ' null\n1.0\n1e3 ',
		new_str: '[1,\n 2]',
	});
});

test('parseToolCalls - preserves JSON-looking shell commands with schemas', t => {
	const command = 'printf \'{"version":"1.0"}\'';
	const result = XMLToolCallParser.parseToolCalls(
		`<execute_bash><command>${command}</command></execute_bash>`,
		{
			execute_bash: {
				type: 'object',
				properties: {command: {type: 'string'}},
			},
		},
	);

	t.is(result[0].parameters.command, command);
});

test('parseToolCalls - parses explicitly typed non-string parameters with schemas', t => {
	const content =
		'<configure><options>{"timeout": 5000}</options><files>["a.txt"]</files><enabled>true</enabled><retries>1.0</retries></configure>';
	const result = XMLToolCallParser.parseToolCalls(content, {
		configure: {
			type: 'object',
			properties: {
				options: {type: 'object'},
				files: {type: 'array'},
				enabled: {type: 'boolean'},
				retries: {type: 'number'},
			},
		},
	});

	t.deepEqual(result[0].parameters, {
		options: {timeout: 5000},
		files: ['a.txt'],
		enabled: true,
		retries: 1,
	});
});

test('parseToolCalls - preserves string values allowed by union schemas', t => {
	const result = XMLToolCallParser.parseToolCalls(
		'<union><nullable>null</nullable><object>{"name":"x"}</object><array>[1,\n 2]</array></union>',
		{
			union: {
				type: 'object',
				properties: {
					nullable: {type: ['string', 'null']},
					object: {type: ['string', 'object']},
					array: {type: ['string', 'array']},
				},
			},
		},
	);

	t.deepEqual(result[0].parameters, {
		nullable: 'null',
		object: '{"name":"x"}',
		array: '[1,\n 2]',
	});
});

test('parseToolCalls - treats invalid JSON as string', t => {
	const content = '<test><invalid>{not valid json}</invalid></test>';
	const result = XMLToolCallParser.parseToolCalls(content);

	t.is(result.length, 1);
	t.is(result[0].toolName, 'test');
	t.deepEqual(result[0].parameters, {invalid: '{not valid json}'});
});

// Markdown code block tests
test('parseToolCalls - extracts tool calls from markdown code blocks', t => {
	const content =
		'```xml\n<read_file><path>/test/file.txt</path></read_file>\n```';
	const result = XMLToolCallParser.parseToolCalls(content);

	t.is(result.length, 1);
	t.is(result[0].toolName, 'read_file');
	t.deepEqual(result[0].parameters, {path: '/test/file.txt'});
});

test('parseToolCalls - handles code blocks without language identifier', t => {
	const content =
		'```\n<read_file><path>/test/file.txt</path></read_file>\n```';
	const result = XMLToolCallParser.parseToolCalls(content);

	t.is(result.length, 1);
	t.is(result[0].toolName, 'read_file');
	t.deepEqual(result[0].parameters, {path: '/test/file.txt'});
});

test('parseToolCalls - handles code blocks with various languages', t => {
	const content =
		'```typescript\n<read_file><path>/test/file.txt</path></read_file>\n```';
	const result = XMLToolCallParser.parseToolCalls(content);

	t.is(result.length, 1);
	t.is(result[0].toolName, 'read_file');
});

// tool_call wrapper tests
test('parseToolCalls - removes tool_call wrapper tags', t => {
	const content =
		'<tool_call><read_file><path>/test/file.txt</path></read_file></tool_call>';
	const result = XMLToolCallParser.parseToolCalls(content);

	t.is(result.length, 1);
	t.is(result[0].toolName, 'read_file');
	t.deepEqual(result[0].parameters, {path: '/test/file.txt'});
});

test('parseToolCalls - skips tool_call tags when found as top-level match', t => {
	const content =
		'<tool_call><read_file><path>/test/file.txt</path></read_file></tool_call>';
	const result = XMLToolCallParser.parseToolCalls(content);

	// Should parse read_file, not tool_call
	t.is(result.length, 1);
	t.is(result[0].toolName, 'read_file');
});

// Special characters and content tests
test('parseToolCalls - handles multiline content', t => {
	const content = `<create_file>
		<path>/test/file.txt</path>
		<content>Line 1
Line 2
Line 3</content>
	</create_file>`;
	const result = XMLToolCallParser.parseToolCalls(content);

	t.is(result.length, 1);
	t.is(result[0].toolName, 'create_file');
	t.is(result[0].parameters.path, '/test/file.txt');
	t.is(result[0].parameters.content, 'Line 1\nLine 2\nLine 3');
});

test('parseToolCalls - handles special characters in content', t => {
	const content =
		'<execute_bash><command>echo "Hello & goodbye" | grep -v "test"</command></execute_bash>';
	const result = XMLToolCallParser.parseToolCalls(content);

	t.is(result.length, 1);
	t.is(result[0].toolName, 'execute_bash');
	t.deepEqual(result[0].parameters, {
		command: 'echo "Hello & goodbye" | grep -v "test"',
	});
});

test('parseToolCalls - handles XML-like content in parameters', t => {
	const content =
		'<create_file><content><div>HTML content</div></content></create_file>';
	const result = XMLToolCallParser.parseToolCalls(content);

	t.is(result.length, 1);
	t.is(result[0].toolName, 'create_file');
	// Should capture the innermost match first
	t.truthy(result[0].parameters.content);
});

test('parseToolCalls - handles escaped characters', t => {
	const content = '<test><value>&lt;tag&gt;</value></test>';
	const result = XMLToolCallParser.parseToolCalls(content);

	t.is(result.length, 1);
	t.is(result[0].toolName, 'test');
	t.deepEqual(result[0].parameters, {value: '&lt;tag&gt;'});
});

test('parseToolCalls - parses offered tool and parameter names containing hyphens and dots', t => {
	const content = [
		'<mcp-github-search><search-query>nanocoder</search-query></mcp-github-search>',
		'<tool.name><param.key>value</param.key></tool.name>',
	].join('\n');
	const result = XMLToolCallParser.parseToolCalls(content, undefined, [
		'mcp-github-search',
		'tool.name',
	]);

	t.is(result.length, 2);
	t.is(result[0].toolName, 'mcp-github-search');
	t.deepEqual(result[0].parameters, {'search-query': 'nanocoder'});
	t.is(result[1].toolName, 'tool.name');
	t.deepEqual(result[1].parameters, {'param.key': 'value'});
});

test('parseToolCalls - hyphenated prose tags are not tool calls, even with nested tags', t => {
	// Custom elements and framework tags share the hyphenated shape of MCP
	// tool names, and are far more common in answers: they must stay prose
	// whether or not they wrap nested tags or text.
	for (const content of [
		'Add <my-component>hello</my-component> to your page.',
		'Wrap it: <app-root><router-outlet></router-outlet></app-root>',
	]) {
		const result = XMLToolCallParser.parseToolCalls(content, undefined, [
			'read_file',
		]);

		t.deepEqual(result, [], content);
	}
});

test('parseToolCalls - a hyphenated call to an unoffered tool stays prose', t => {
	const content =
		'<mcp-github-search><search-query>nanocoder</search-query></mcp-github-search>';

	t.deepEqual(
		XMLToolCallParser.parseToolCalls(content, undefined, ['read_file']),
		[],
		'offered list without the tool',
	);
	t.deepEqual(
		XMLToolCallParser.parseToolCalls(content),
		[],
		'no offered list at all',
	);
});

test('parseToolCalls - a hyphenated call with no parameters parses when offered', t => {
	const result = XMLToolCallParser.parseToolCalls(
		'<mcp-github-search></mcp-github-search>',
		undefined,
		['mcp-github-search'],
	);

	t.is(result.length, 1);
	t.is(result[0].toolName, 'mcp-github-search');
	t.deepEqual(result[0].parameters, {});
});

test('detectMalformedToolCall - detects [tool_use: name] and <parameter=name> with hyphens and dots', t => {
	for (const content of [
		'[tool_use: mcp-github-search]',
		'[Tool: aws.dynamodb.query]',
		'<parameter=mcp-github-search>',
	]) {
		const result = XMLToolCallParser.detectMalformedToolCall(content);

		t.truthy(result, content);
	}
});

// Edge cases
test('parseToolCalls - returns empty array for no tool calls', t => {
	const content = 'Just some regular text without any tool calls';
	const result = XMLToolCallParser.parseToolCalls(content);

	t.deepEqual(result, []);
});

test('parseToolCalls - handles empty string', t => {
	const content = '';
	const result = XMLToolCallParser.parseToolCalls(content);

	t.deepEqual(result, []);
});

test('parseToolCalls - handles whitespace-only content', t => {
	const content = '   \n\t\n   ';
	const result = XMLToolCallParser.parseToolCalls(content);

	t.deepEqual(result, []);
});

test('parseToolCalls - does not parse an unclosed call, and findUnclosedToolCall names it', t => {
	const content = '<read_file><path>/test/file.txt</path>';

	t.deepEqual(XMLToolCallParser.parseToolCalls(content), []);
	t.is(
		XMLToolCallParser.findUnclosedToolCall(content, ['read_file']),
		'read_file',
	);
});

test('parseToolCalls - marks a call whose parameter is closed with the wrong tag', t => {
	const content = '<read_file><path>/test/file.txt</wrong_close></read_file>';
	const result = XMLToolCallParser.parseToolCalls(content);

	// The outer tags still match, but <path> is never closed, so the call has
	// no usable arguments.
	t.is(result.length, 1);
	t.is(result[0].toolName, 'read_file');
	t.deepEqual(result[0].parameters, {});
	t.is(result[0].brokenTag, '<path>');
});

test('parseToolCalls - a complete call has no brokenTag, even with XML in a value', t => {
	const content =
		'<write_file><path>a.html</path><content><div>hi<br></div></content></write_file>';
	const result = XMLToolCallParser.parseToolCalls(content);

	t.is(result.length, 1);
	t.is(result[0].brokenTag, undefined);
});

test('findUnclosedToolCall - skips code, prose and calls that parse', t => {
	const tools = ['read_file', 'write_file'];
	for (const content of [
		'Add a <br> after the title.',
		'Next I will use <read_file> to check it.',
		'```xml\n<read_file><path>a.ts</path>\n```',
		'Call it as `<read_file><path>a.ts</path>` and close it.',
		'<write_file><path>a.md</path><content><read_file><path>x</path></content></write_file>',
		'<my_config><setting>on</setting>',
	]) {
		t.is(XMLToolCallParser.findUnclosedToolCall(content, tools), undefined, content);
	}
});

test('parseToolCalls - handles nested tool names', t => {
	// Parameters can have same name as parent tool
	const content = '<read_file><read_file>nested_value</read_file></read_file>';
	const result = XMLToolCallParser.parseToolCalls(content);

	// The first </read_file> closes the parameter, so the call ends at the
	// second one.
	t.is(result.length, 1);
	t.is(result[0].toolName, 'read_file');
	t.deepEqual(result[0].parameters, {read_file: 'nested_value'});
	t.is(result[0].brokenTag, undefined);
});

test('parseToolCalls - does not run a call left open into the next call to the same tool', t => {
	const content =
		'<read_file><read_file>a.ts</read_file>\n<read_file><path>b.ts</path></read_file>';
	const result = XMLToolCallParser.parseToolCalls(content);

	// The outer <read_file> is never closed: the last </read_file> pairs with
	// the second call's opening tag.
	t.is(result.length, 2);
	t.is(result[0].brokenTag, '<read_file>');
	t.deepEqual(result[1].parameters, {path: 'b.ts'});
});

test('findToolCallRanges - covers the whole of a call that holds a tag with its own name', t => {
	const content = '<read_file><read_file>a.ts</read_file></read_file>';

	t.deepEqual(XMLToolCallParser.findToolCallRanges(content), [
		[0, content.length],
	]);
});

test('parseToolCalls - handles tool names with underscores and numbers', t => {
	const content = '<tool_name_123><param_1>value</param_1></tool_name_123>';
	const result = XMLToolCallParser.parseToolCalls(content);

	t.is(result.length, 1);
	t.is(result[0].toolName, 'tool_name_123');
	t.deepEqual(result[0].parameters, {param_1: 'value'});
});

test('parseToolCalls - handles case sensitivity', t => {
	const content = '<ReadFile><Path>/test/file.txt</Path></ReadFile>';
	const result = XMLToolCallParser.parseToolCalls(content);

	t.is(result.length, 1);
	t.is(result[0].toolName, 'ReadFile');
	t.deepEqual(result[0].parameters, {Path: '/test/file.txt'});
});

// convertToToolCalls tests
test('convertToToolCalls - converts parsed calls to ToolCall format', t => {
	const parsed = [
		{toolName: 'read_file', parameters: {path: '/test/file.txt'}},
		{toolName: 'create_file', parameters: {path: '/new.txt', content: 'test'}},
	];

	const result = XMLToolCallParser.convertToToolCalls(parsed);

	t.is(result.length, 2);
	// IDs are generated, unique, and collision-resistant (not parse-index based)
	t.regex(result[0].id, /^tool_\d+_[0-9a-f]+$/);
	t.regex(result[1].id, /^tool_\d+_[0-9a-f]+$/);
	t.not(result[0].id, result[1].id);
	t.is(result[0].function.name, 'read_file');
	t.deepEqual(result[0].function.arguments, {path: '/test/file.txt'});
	t.is(result[1].function.name, 'create_file');
	t.deepEqual(result[1].function.arguments, {
		path: '/new.txt',
		content: 'test',
	});
});

test('convertToToolCalls - generates unique IDs', t => {
	const parsed = [
		{toolName: 'tool1', parameters: {}},
		{toolName: 'tool2', parameters: {}},
		{toolName: 'tool3', parameters: {}},
	];

	const result = XMLToolCallParser.convertToToolCalls(parsed);

	const ids = result.map(call => call.id);
	const uniqueIds = new Set(ids);
	t.is(ids.length, uniqueIds.size);
});

// removeToolCallsFromContent tests
test('removeToolCallsFromContent - removes tool calls from plain text', t => {
	const content = `Here is some text
<read_file><path>/test/file.txt</path></read_file>
And some more text`;

	const result = XMLToolCallParser.removeToolCallsFromContent(content, ['read_file']);

	t.is(result, 'Here is some text\n\nAnd some more text');
});

test('removeToolCallsFromContent - removes code blocks containing tool calls', t => {
	const content = `Some text
\`\`\`xml
<read_file><path>/test/file.txt</path></read_file>
\`\`\`
More text`;

	const result = XMLToolCallParser.removeToolCallsFromContent(content, ['read_file']);

	t.is(result, 'Some text\n\nMore text');
});

test('removeToolCallsFromContent - keeps code blocks without tool calls', t => {
	const content = `Some text
\`\`\`html
<kbd>Ctrl</kbd>
\`\`\`
More text`;

	const result = XMLToolCallParser.removeToolCallsFromContent(content, ['read_file']);

	t.is(result, content);
});

test('removeToolCallsFromContent - preserves markup around a tool call', t => {
	const content = '<kbd>see <read_file><path>a.ts</path></read_file></kbd>';
	const result = XMLToolCallParser.removeToolCallsFromContent(content, [
		'read_file',
	]);

	t.is(result, '<kbd>see </kbd>');
});

test('removeToolCallsFromContent - removes multiple tool calls', t => {
	const content = `Text
<read_file><path>/file1.txt</path></read_file>
Middle text
<read_file><path>/file2.txt</path></read_file>
End text`;

	const result = XMLToolCallParser.removeToolCallsFromContent(content, ['read_file']);

	t.false(result.includes('<read_file>'));
	t.true(result.includes('Text'));
	t.true(result.includes('Middle text'));
	t.true(result.includes('End text'));
});

test('removeToolCallsFromContent - removes tool_call wrappers', t => {
	const content = `Text
<tool_call><read_file><path>/test.txt</path></read_file></tool_call>
More text`;

	const result = XMLToolCallParser.removeToolCallsFromContent(content, ['read_file']);

	t.false(result.includes('<tool_call>'));
	t.false(result.includes('<read_file>'));
	t.true(result.includes('Text'));
});

test('removeToolCallsFromContent - cleans up excessive whitespace', t => {
	const content = `Line 1


<read_file><path>/test.txt</path></read_file>


Line 2`;

	const result = XMLToolCallParser.removeToolCallsFromContent(content, ['read_file']);

	// Should reduce multiple newlines to double newlines
	t.false(result.includes('\n\n\n'));
});

test('removeToolCallsFromContent - handles empty content', t => {
	const content = '';
	const result = XMLToolCallParser.removeToolCallsFromContent(content, ['read_file']);

	t.is(result, '');
});

test('removeToolCallsFromContent - handles content with only tool calls', t => {
	const content = '<read_file><path>/test.txt</path></read_file>';
	const result = XMLToolCallParser.removeToolCallsFromContent(content, ['read_file']);

	t.is(result, '');
});

test('removeToolCallsFromContent - removes a call that holds a tag with its own name', t => {
	const content =
		'Reading it now.\n<read_file><read_file>a.ts</read_file></read_file>';

	const result = XMLToolCallParser.removeToolCallsFromContent(content, ['read_file']);

	t.is(result, 'Reading it now.');
});

// hasToolCalls tests
test('hasToolCalls - returns true for content with tool calls', t => {
	const content = '<read_file><path>/test/file.txt</path></read_file>';
	const result = XMLToolCallParser.hasToolCalls(content);

	t.true(result);
});

test('hasToolCalls - returns true for tool calls in code blocks', t => {
	const content =
		'```\n<read_file><path>/test/file.txt</path></read_file>\n```';
	const result = XMLToolCallParser.hasToolCalls(content);

	t.true(result);
});

test('hasToolCalls - returns false for plain text', t => {
	const content = 'Just some regular text';
	const result = XMLToolCallParser.hasToolCalls(content);

	t.false(result);
});

test('hasToolCalls - returns false for empty string', t => {
	const content = '';
	const result = XMLToolCallParser.hasToolCalls(content);

	t.false(result);
});

test('hasToolCalls - returns false for incomplete XML', t => {
	const content = '<read_file><path>/test';
	const result = XMLToolCallParser.hasToolCalls(content);

	t.false(result);
});

// detectMalformedToolCall tests
test('detectMalformedToolCall - detects [tool_use: name] syntax', t => {
	const content = '[tool_use: read_file]';
	const result = XMLToolCallParser.detectMalformedToolCall(content);

	t.truthy(result);
	t.true(result!.error.includes('[tool_use: name]'));
	t.true(result!.examples.includes('native tool calling'));
});

test('detectMalformedToolCall - detects [Tool: name] syntax', t => {
	const content = '[Tool: read_file]';
	const result = XMLToolCallParser.detectMalformedToolCall(content);

	t.truthy(result);
	t.true(result!.error.includes('[tool_use: name]'));
	t.true(result!.examples.includes('native tool calling'));
});

test('detectMalformedToolCall - detects [Tool: name] in context', t => {
	const content =
		'Let me read the file for you.\n\n[Tool: read_file]\nThe file contains...';
	const result = XMLToolCallParser.detectMalformedToolCall(content);

	t.truthy(result);
	t.true(result!.error.includes('[tool_use: name]'));
});

test('detectMalformedToolCall - returns null for <function=name> (now parsed as Llama 3.x format)', t => {
	// <function=name>{json}</function> is the Llama 3.x zero-shot custom
	// function call format. It is parsed as a real tool call by
	// parseFunctionTagToolCalls in tool-parser.ts and must NOT be flagged
	// as malformed at the XML layer.
	const content = '<function=read_file>{"path": "/test.txt"}</function>';
	const result = XMLToolCallParser.detectMalformedToolCall(content);

	t.is(result, null);
});

test('detectMalformedToolCall - detects <parameter=name> syntax', t => {
	const content =
		'<read_file><parameter=path>/test.txt</parameter></read_file>';
	const result = XMLToolCallParser.detectMalformedToolCall(content);

	t.truthy(result);
	t.true(result!.error.includes('<parameter=name>'));
});

test('detectMalformedToolCall - detects generic </parameter> closing tag', t => {
	const content =
		'<read_file><parameter=path>/test.txt</parameter></read_file>';
	const result = XMLToolCallParser.detectMalformedToolCall(content);

	t.truthy(result);
	t.truthy(result!.error);
});

test('detectMalformedToolCall - returns null for valid XML', t => {
	const content = '<read_file><path>/test.txt</path></read_file>';
	const result = XMLToolCallParser.detectMalformedToolCall(content);

	t.is(result, null);
});

test('detectMalformedToolCall - returns null for plain text', t => {
	const content = 'Just regular text';
	const result = XMLToolCallParser.detectMalformedToolCall(content);

	t.is(result, null);
});

test('detectMalformedToolCall - includes helpful examples in error', t => {
	const content = '<read_file><parameter=path>/test.txt</parameter></read_file>';
	const result = XMLToolCallParser.detectMalformedToolCall(content);

	t.truthy(result);
	t.true(result!.examples.includes('native tool calling'));
	t.true(result!.examples.includes('function calling interface'));
});

// Complex integration tests
test('full workflow - parse, convert, and extract multiple tool calls', t => {
	const content = `Let me help you with that.

\`\`\`xml
<read_file><path>/src/app.ts</path></read_file>
<read_file><path>/src/config.ts</path></read_file>
\`\`\`

I'll read those files for you.`;

	// Check detection
	t.true(XMLToolCallParser.hasToolCalls(content));

	// Parse
	const parsed = XMLToolCallParser.parseToolCalls(content);
	t.is(parsed.length, 2);

	// Convert
	const toolCalls = XMLToolCallParser.convertToToolCalls(parsed);
	t.is(toolCalls.length, 2);
	t.is(toolCalls[0].function.name, 'read_file');
	t.is(toolCalls[1].function.name, 'read_file');

	// Remove from content
	const cleaned = XMLToolCallParser.removeToolCallsFromContent(content, ['read_file']);
	t.false(cleaned.includes('<read_file>'));
	t.true(cleaned.includes('Let me help you'));
	t.true(cleaned.includes("I'll read those files"));
});

test('full workflow - handles mixed content with malformed detection', t => {
	const malformedContent =
		'<read_file><parameter=path>/test.txt</parameter></read_file>';

	// Should detect malformation
	const malformed = XMLToolCallParser.detectMalformedToolCall(malformedContent);
	t.truthy(malformed);

	// Should not parse as valid tool calls
	const parsed = XMLToolCallParser.parseToolCalls(malformedContent);
	t.is(parsed.length, 0);

	// Should not be detected as having tool calls
	t.false(XMLToolCallParser.hasToolCalls(malformedContent));
});

test('stress test - handles large number of tool calls', t => {
	const toolCalls = Array.from(
		{length: 100},
		(_, i) => `<read_file><path>/file${i}.txt</path></read_file>`,
	).join('\n');

	const parsed = XMLToolCallParser.parseToolCalls(toolCalls);
	t.is(parsed.length, 100);

	const converted = XMLToolCallParser.convertToToolCalls(parsed);
	t.is(converted.length, 100);
});

test('stress test - handles deeply nested parameters', t => {
	const content =
		'<test><config>{"level1": {"level2": {"level3": {"value": 42}}}}</config></test>';
	const parsed = XMLToolCallParser.parseToolCalls(content);

	t.is(parsed.length, 1);
	t.deepEqual(parsed[0].parameters.config, {
		level1: {level2: {level3: {value: 42}}},
	});
});

test('stress test - handles very long parameter values', t => {
	const longValue = 'x'.repeat(10000);
	const content = `<test><data>${longValue}</data></test>`;
	const parsed = XMLToolCallParser.parseToolCalls(content);

	t.is(parsed.length, 1);
	t.is((parsed[0].parameters.data as string).length, 10000);
});

// HTML tag rejection tests
test('parseToolCalls - rejects HTML div tags', t => {
	const content = '<div><p>Some HTML content</p></div>';
	const result = XMLToolCallParser.parseToolCalls(content);

	t.is(result.length, 0);
});

test('parseToolCalls - rejects HTML ul/li list tags', t => {
	const content = '<ul><li>Item 1</li><li>Item 2</li></ul>';
	const result = XMLToolCallParser.parseToolCalls(content);

	t.is(result.length, 0);
});

test('parseToolCalls - rejects HTML table tags', t => {
	const content = '<table><tr><td>Cell 1</td><td>Cell 2</td></tr></table>';
	const result = XMLToolCallParser.parseToolCalls(content);

	t.is(result.length, 0);
});

test('parseToolCalls - rejects HTML header tags', t => {
	const content = '<h1>Title</h1><h2>Subtitle</h2>';
	const result = XMLToolCallParser.parseToolCalls(content);

	t.is(result.length, 0);
});

test('parseToolCalls - rejects HTML formatting tags', t => {
	const content = '<strong>Bold</strong><em>Italic</em>';
	const result = XMLToolCallParser.parseToolCalls(content);

	t.is(result.length, 0);
});

test('parseToolCalls - rejects mixed HTML and valid tool calls correctly', t => {
	const content = `<div>Some HTML</div>
<read_file><path>/test.txt</path></read_file>
<p>More HTML</p>`;
	const result = XMLToolCallParser.parseToolCalls(content);

	// Should only parse the valid tool call, not the HTML
	t.is(result.length, 1);
	t.is(result[0].toolName, 'read_file');
});

test('parseToolCalls - allows valid tool calls with HTML-like parameter content', t => {
	const content =
		'<create_file><path>/test.html</path><content><div>HTML content</div></content></create_file>';
	const result = XMLToolCallParser.parseToolCalls(content);

	// Should parse the tool call, with HTML as parameter value
	t.is(result.length, 1);
	t.is(result[0].toolName, 'create_file');
	t.truthy(result[0].parameters.content);
});

test('parseToolCalls - trims padded identifier parameters with real tool schemas', t => {
	for (const xml of [
		'<read_file>\n<path> src/a.ts </path>\n</read_file>',
		'<read_file>\n  <path>\n    src/a.ts\n  </path>\n</read_file>',
	]) {
		const result = XMLToolCallParser.parseToolCalls(xml, {
			read_file: {
				type: 'object',
				properties: {path: {type: 'string'}},
			},
		});
		t.is(result[0].parameters.path, 'src/a.ts');
	}
});

test('parseToolCalls - trims a padded enum before schema validation', t => {
	const schema = {
		type: 'object' as const,
		properties: {
			operation: {type: 'string' as const, enum: ['delete', 'move', 'copy', 'mkdir']},
			path: {type: 'string' as const},
		},
	};
	const result = XMLToolCallParser.parseToolCalls(
		'<file_op><operation> delete </operation><path>a.ts</path></file_op>',
		{file_op: schema},
	);

	t.is(result[0].parameters.operation, 'delete');
});

test('parseToolCalls - trims boundary padding without altering internal spaces', t => {
	const result = XMLToolCallParser.parseToolCalls(
		'<read_file><path> src/a b.ts </path></read_file>',
		{
			read_file: {
				type: 'object',
				properties: {path: {type: 'string'}},
			},
		},
	);

	t.is(result[0].parameters.path, 'src/a b.ts');
});

test('parseToolCalls - keeps a numeric-looking identifier parameter a string', t => {
	const result = XMLToolCallParser.parseToolCalls(
		'<read_file><path> 42 </path></read_file>',
		{
			read_file: {
				type: 'object',
				properties: {path: {type: 'string'}},
			},
		},
	);

	t.is(result[0].parameters.path, '42');
});

test('parseToolCalls - keeps exact free-text values that share no trim entry', t => {
	const schema = {
		type: 'object' as const,
		properties: {
			text: {type: 'string' as const},
		},
	};
	const result = XMLToolCallParser.parseToolCalls(
		'<browser><action> type </action><text>  value  </text></browser>',
		{browser: schema},
	);

	t.is(result[0].parameters.action, 'type');
	t.is(result[0].parameters.text, '  value  ');
});

test('parseToolCalls - leaves unknown custom tools untouched', t => {
	const result = XMLToolCallParser.parseToolCalls(
		'<custom_tool><pattern>  needle  </pattern></custom_tool>',
		{
			custom_tool: {
				type: 'object',
				properties: {pattern: {type: 'string'}},
			},
		},
	);

	t.is(result[0].parameters.pattern, '  needle  ');
});

test('parseToolCalls - a custom tool on a conditionally registered name keeps whitespace', t => {
	// git tools are only registered inside a git repository, so outside one
	// a custom or MCP tool may legally hold the name git_diff.
	const result = XMLToolCallParser.parseToolCalls(
		'<git_diff><file> report.md </file></git_diff>',
		{
			git_diff: {
				type: 'object',
				properties: {file: {type: 'string'}},
			},
		},
	);

	t.is(result[0].parameters.file, ' report.md ');
});
