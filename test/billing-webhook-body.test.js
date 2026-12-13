import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import express from 'express';
import { billingWebhook } from '../routes/billing.js';

test('webhook parser receives exact bytes with query strings and trailing slashes', async (t) => {
	const source = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
	assert.ok(source.indexOf('app.use(billingWebhook)') >= 0 && source.indexOf('app.use(billingWebhook)') < source.indexOf('app.use(express.json('));
	const app = express();
	const route = billingWebhook.stack[0].route;
	const original = route.stack[1].handle;
	t.after(() => { route.stack[1].handle = original; });
	route.stack[1].handle = (req, res) => res.send(req.body);
	app.use(billingWebhook);
	app.use(express.json());
	app.post('/regular', (req, res) => res.json(req.body));
	const server = app.listen(0, '127.0.0.1');
	await new Promise((resolve) => server.once('listening', resolve));
	t.after(() => new Promise((resolve) => server.close(resolve)));
	const body = '{ "id" : "evt_test" }\n';
	for (const path of ['/billing/webhook', '/billing/webhook?source=test', '/billing/webhook/', '/regular']) {
		const response = await fetch('http://127.0.0.1:' + server.address().port + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
		assert.equal(response.status, 200);
		assert.equal(await response.text(), path === '/regular' ? JSON.stringify(JSON.parse(body)) : body);
	}
});
