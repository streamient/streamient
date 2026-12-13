import { it } from 'node:test';
import assert from 'node:assert/strict';
import nodemailer from 'nodemailer';
import config from '../config.js';
import authRoutes from '../routes/auth.js';
import { sendVerificationEmail } from '../services/email_service.js';
import { User } from '../model/user.js';
import { PendingSignup } from '../model/pending_signup.js';
import { SystemSetting } from '../model/system_setting.js';

it('sends the signup name in the confirmation greeting with the saved verification token', async (t) => {
	const name = 'Chrome QA A&B <tag> \" $&';
	const email = 'signup-greeting@example.invalid';
	let pending;
	let message;
	const originalSmtp = config.smtp;
	config.smtp = { servers: [{ name: 'signup-greeting-test', host: 'smtp.example.invalid', port: 1025, from: 'test@example.invalid' }] };
	t.after(() => { config.smtp = originalSmtp; });
	t.mock.method(User, 'findOne', async () => null);
	t.mock.method(PendingSignup, 'deleteMany', async () => ({}));
	t.mock.method(PendingSignup, 'create', async (data) => { pending = data; return data; });
	t.mock.method(SystemSetting, 'findOne', async () => null);
	t.mock.method(nodemailer, 'createTransport', () => ({ sendMail: async (data) => { message = data; return { accepted: [data.to] }; } }));
	const handler = authRoutes.stack.find((layer) => layer.route?.path === '/signup').route.stack[0].handle;
	const response = { status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; } };
	await handler({ body: { email, name } }, response);
	assert.equal(response.statusCode, 200);
	assert.equal(pending.name, name);
	assert.equal(message.to, email);
	assert.equal(message.subject, 'Confirm your Streamient account');
	assert.ok(message.html.includes('<p>Hi Chrome QA A&amp;B &lt;tag&gt; &quot; $&amp;,</p>'));
	assert.equal(message.html.includes('<tag>'), false);
	assert.ok(message.html.includes(`${config.appUrl.replace(/\/$/, '')}/verify?token=${encodeURIComponent(pending.token)}`));
	assert.equal(message.html.includes('{{name}}'), false);
	t.mock.method(SystemSetting, 'findOne', async ({ key }) => key.endsWith('.subject') ? { value: 'Confirm {{name}}' } : null);
	await sendVerificationEmail(email, 'token +/&?', name, 'https://signup.example.invalid/');
	assert.equal(message.subject, `Confirm ${name}`);
	assert.ok(message.html.includes('https://signup.example.invalid/verify?token=token%20%2B%2F%26%3F'));
});

function signupFixture(t, sendMail) {
	const email = 'owner@example.invalid';
	const originalSmtp = config.smtp;
	config.smtp = { servers: [{ name: t.name, host: 'smtp.example.invalid', port: 1025, from: 'test@example.invalid' }] };
	t.after(() => { config.smtp = originalSmtp; });
	t.mock.method(User, 'findOne', async () => null);
	t.mock.method(SystemSetting, 'findOne', async () => null);
	t.mock.method(nodemailer, 'createTransport', () => ({ sendMail }));
	const pending = new Map();
	let id = 0;
	t.mock.method(PendingSignup, 'create', async (data) => {
		const record = { ...data, _id: ++id, createdAt: new Date(1) };
		pending.set(id, record);
		return record;
	});
	t.mock.method(PendingSignup, 'deleteMany', async (filter) => {
		if (filter._id) return pending.delete(filter._id);
		for (const row of pending.values()) {
			if (filter.email !== row.email) continue;
			if (!filter.$or || row.createdAt < filter.$or[0].createdAt.$lt || (+row.createdAt === +filter.$or[1].createdAt && row._id < filter.$or[1]._id.$lt)) pending.delete(row._id);
		}
	});
	const handler = authRoutes.stack.find((layer) => layer.route?.path === '/signup').route.stack[0].handle;
	const signup = async (name) => {
		const response = { status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; } };
		await handler({ body: { email, name } }, response);
		return response;
	};
	return { signup, pending };
}

it('keeps the original signup and credentials on insert failure, SMTP rejection or unknown delivery', async (t) => {
	const deliveries = [{ accepted: ['owner@example.invalid'] }, { accepted: [], rejected: ['owner@example.invalid'] }, { accepted: ['owner@example.invalid'], rejected: ['other'] }, undefined, new Error('SMTP failed')];
	const { signup, pending } = signupFixture(t, async () => {
		const result = deliveries.shift();
		if (result instanceof Error) throw result;
		return result;
	});
	assert.equal((await signup('Original')).statusCode, 200);
	const original = { ...pending.get(1) };
	for (let i = 0; i < 4; i++) {
		const res = await signup('Replacement');
		assert.equal(res.statusCode, 503);
		assert.ok(res.body.error);
		assert.deepEqual([...pending.values()], [original]);
	}
	t.mock.method(PendingSignup, 'create', async () => { throw new Error('insert failed'); });
	assert.equal((await signup('Failed insert')).statusCode, 500);
	assert.deepEqual([...pending.values()], [original]);
});

it('a late SMTP result cannot remove the newer accepted signup', async (t) => {
	const started = Promise.withResolvers();
	const delayed = Promise.withResolvers();
	const { signup, pending } = signupFixture(t, async ({ to, html }) => {
		if (html.includes('Delayed')) {
			started.resolve();
			await delayed.promise;
		}
		return { accepted: [to] };
	});
	const first = signup('Delayed');
	await started.promise;
	assert.equal((await signup('Newest')).statusCode, 200);
	delayed.resolve();
	assert.equal((await first).statusCode, 200);
	assert.deepEqual([...pending.values()].map((item) => item.name), ['Newest']);
});
