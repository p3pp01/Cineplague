/**
 * SMTP transport contract against an in-process fake server: the command
 * sequence, authentication, the MIME message, and how rejections surface.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import net from 'node:net';
import type { RenderedNotification } from '../core/agent.js';

/** The System -> General mail server a hostless connection falls back to. */
let systemServer: Record<string, unknown> | null = null;
vi.mock('#lib/server/settings/mail-server.js', () => ({
	getMailServer: async () => systemServer
}));

const { buildMessage, parseAddress, sendSmtpEmail, smtpAgent } = await import('./smtp.js');

const message: RenderedNotification = {
	event: 'import',
	title: 'Imported: Amélie (2001)',
	body: 'Movie imported into the library\n.leading dot line',
	color: 0x57f287,
	url: 'https://cinephage.example/library/movie/1',
	imageUrl: null,
	fields: [{ name: 'Quality', value: '1080p <WEB-DL>' }],
	timestamp: '2026-01-01T00:00:00.000Z'
};

interface FakeServerOptions {
	auth?: string;
	rejectRecipient?: boolean;
}

interface FakeServer {
	port: number;
	commands: string[];
	data: string;
	close: () => Promise<void>;
}

const servers: FakeServer[] = [];

afterEach(async () => {
	systemServer = null;
	await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function startServer(options: FakeServerOptions = {}): Promise<FakeServer> {
	const state = { commands: [] as string[], data: '' };
	const server = net.createServer((socket) => {
		let buffer = '';
		let inData = false;
		let loginStep = 0;
		socket.write('220 fake.smtp ESMTP\r\n');
		socket.on('data', (chunk) => {
			buffer += chunk.toString('utf8');
			let index: number;
			while ((index = buffer.indexOf('\r\n')) !== -1) {
				const line = buffer.slice(0, index);
				buffer = buffer.slice(index + 2);
				if (inData) {
					if (line === '.') {
						inData = false;
						socket.write('250 2.0.0 queued\r\n');
					} else {
						state.data += `${line}\r\n`;
					}
					continue;
				}
				state.commands.push(line);
				if (loginStep === 1) {
					loginStep = 2;
					socket.write('334 UGFzc3dvcmQ6\r\n');
					continue;
				}
				if (loginStep === 2) {
					loginStep = 0;
					socket.write('235 ok\r\n');
					continue;
				}
				const verb = line.split(' ')[0].toUpperCase();
				if (verb === 'EHLO') {
					const auth = options.auth ? `250-AUTH ${options.auth}\r\n` : '';
					socket.write(`250-fake.smtp\r\n${auth}250 8BITMIME\r\n`);
				} else if (verb === 'AUTH') {
					if (line.startsWith('AUTH LOGIN')) {
						loginStep = 1;
						socket.write('334 VXNlcm5hbWU6\r\n');
					} else {
						socket.write('235 ok\r\n');
					}
				} else if (verb === 'RCPT' && options.rejectRecipient) {
					socket.write('550 5.1.1 no such user\r\n');
				} else if (verb === 'DATA') {
					inData = true;
					socket.write('354 go ahead\r\n');
				} else if (verb === 'QUIT') {
					socket.end('221 bye\r\n');
				} else {
					socket.write('250 ok\r\n');
				}
			}
		});
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	const fake: FakeServer = {
		port: (server.address() as net.AddressInfo).port,
		get commands() {
			return state.commands;
		},
		get data() {
			return state.data;
		},
		close: () => new Promise<void>((resolve) => server.close(() => resolve()))
	};
	servers.push(fake);
	return fake;
}

function decodeParts(data: string): string[] {
	return [
		...data.matchAll(/Content-Transfer-Encoding: base64\r\n\r\n([A-Za-z0-9+/=\r\n]+?)\r\n--/g)
	].map((match) => Buffer.from(match[1].replace(/\r\n/g, ''), 'base64').toString('utf8'));
}

const plainConfig = (port: number) => ({
	host: '127.0.0.1',
	port,
	security: 'none',
	from: 'cine@example.com',
	to: 'a@example.com'
});

describe('smtp agent', () => {
	it('runs the full transaction and sends a multipart message', async () => {
		const server = await startServer({ auth: 'PLAIN LOGIN' });

		const result = await smtpAgent.send(
			{
				...plainConfig(server.port),
				username: 'bob',
				password: 'secret',
				from: 'Cinephage <cine@example.com>',
				to: 'a@example.com, b@example.com'
			},
			message,
			{ event: 'import' }
		);

		expect(result).toEqual({ ok: true });
		expect(server.commands).toEqual([
			'EHLO cinephage',
			`AUTH PLAIN ${Buffer.from('\0bob\0secret').toString('base64')}`,
			'MAIL FROM:<cine@example.com>',
			'RCPT TO:<a@example.com>',
			'RCPT TO:<b@example.com>',
			'DATA',
			'QUIT'
		]);
		expect(server.data).toContain('From: "Cinephage" <cine@example.com>');
		expect(server.data).toContain('To: a@example.com, b@example.com');
		expect(server.data).toContain(
			`Subject: =?UTF-8?B?${Buffer.from('Imported: Amélie (2001)').toString('base64')}?=`
		);
		expect(server.data).toContain('X-Cinephage-Event: import');

		const [text, html] = decodeParts(server.data);
		expect(text).toContain('.leading dot line');
		expect(text).toContain('Quality: 1080p <WEB-DL>');
		expect(text).toContain('https://cinephage.example/library/movie/1');
		expect(html).toContain('1080p &lt;WEB-DL&gt;');
		expect(html).toContain('href="https://cinephage.example/library/movie/1"');
		expect(html).toContain('>IMPORTED</span>');
		// The logo travels inside the message, referenced by Content-ID.
		expect(html).toContain('src="cid:logo@cinephage"');
		expect(html).not.toContain('githubusercontent');
		expect(server.data).toContain('Content-Type: multipart/related; type="multipart/alternative"');
		expect(server.data).toContain('Content-ID: <logo@cinephage>');
		const logo =
			/Content-Disposition: inline; filename="cinephage.png"\r\n\r\n([A-Za-z0-9+/=\r\n]+?)\r\n--/.exec(
				server.data
			);
		expect(
			Buffer.from(logo?.[1].replace(/\r\n/g, '') ?? '', 'base64')
				.subarray(1, 4)
				.toString()
		).toBe('PNG');
		expect(html).toContain('href="https://cinephage.example/settings/integrations/notifications"');
	});

	it('falls back to AUTH LOGIN when PLAIN is not offered', async () => {
		const server = await startServer({ auth: 'LOGIN' });

		const result = await smtpAgent.test(
			{ ...plainConfig(server.port), username: 'bob', password: 'secret' },
			{ ...message, event: 'test', title: 'Cineplague test notification' }
		);

		expect(result).toEqual({ ok: true });
		expect(server.commands.slice(1, 4)).toEqual([
			'AUTH LOGIN',
			Buffer.from('bob').toString('base64'),
			Buffer.from('secret').toString('base64')
		]);
	});

	it('reports a rejected recipient with the SMTP status', async () => {
		const server = await startServer({ rejectRecipient: true });

		const result = await smtpAgent.send(plainConfig(server.port), message, { event: 'import' });

		expect(result.ok).toBe(false);
		expect(result.status).toBe(550);
		expect(result.error).toMatch(/Recipient rejected: 550/);
	});

	it('refuses STARTTLS mode against a server that does not offer it', async () => {
		const server = await startServer();

		const result = await smtpAgent.send(
			{ ...plainConfig(server.port), security: 'starttls' },
			message,
			{ event: 'import' }
		);

		expect(result.ok).toBe(false);
		expect(result.error).toMatch(/STARTTLS/);
		expect(server.commands).not.toContain('MAIL FROM:<cine@example.com>');
	});

	it('fails fast on missing or unsafe configuration', async () => {
		const base = { host: 'smtp.example.com', from: 'cine@example.com', to: 'a@example.com' };
		const payload = { event: 'import' as const };

		const noHost = await smtpAgent.send({ ...base, host: '' }, message, payload);
		expect(noHost.error).toMatch(/No SMTP server/);

		const injected = await smtpAgent.send(
			{ ...base, from: 'x@y.z\r\nBcc: evil@x.y' },
			message,
			payload
		);
		expect(injected.error).toMatch(/Sender/);

		const badRecipient = await smtpAgent.send(
			{ ...base, to: 'a@example.com, not-an-address' },
			message,
			payload
		);
		expect(badRecipient.error).toMatch(/not-an-address/);
	});
});

describe('system mail server fallback', () => {
	it('sends a hostless connection through the system server, to its own recipients', async () => {
		const server = await startServer({ auth: 'PLAIN' });
		systemServer = {
			...plainConfig(server.port),
			username: 'mailer',
			password: 'secret',
			from: 'System <system@example.com>'
		};

		const result = await smtpAgent.send({ to: 'me@example.com' }, message, { event: 'import' });

		expect(result).toEqual({ ok: true });
		expect(server.commands).toContain(
			`AUTH PLAIN ${Buffer.from('\0mailer\0secret').toString('base64')}`
		);
		expect(server.commands).toContain('MAIL FROM:<system@example.com>');
		expect(server.commands).toContain('RCPT TO:<me@example.com>');
	});

	it('keeps the connection sender when it sets one', async () => {
		const server = await startServer();
		systemServer = { ...plainConfig(server.port), from: 'system@example.com' };

		await smtpAgent.send({ to: 'me@example.com', from: 'alerts@example.com' }, message, {
			event: 'import'
		});

		expect(server.commands).toContain('MAIL FROM:<alerts@example.com>');
	});

	it('ignores the system server when the connection has its own host', async () => {
		const own = await startServer();
		systemServer = { host: '203.0.113.1', port: 25, security: 'none', from: 's@example.com' };

		const result = await smtpAgent.send(plainConfig(own.port), message, { event: 'import' });

		expect(result).toEqual({ ok: true });
		expect(own.commands).toContain('MAIL FROM:<cine@example.com>');
	});
});

describe('account emails', () => {
	it('sends to the given address with the template overrides', async () => {
		const server = await startServer();

		const result = await sendSmtpEmail(
			{ ...plainConfig(server.port), to: 'admin@example.com' },
			'alice@example.com',
			{ ...message, event: 'test', title: 'Reset your password', fields: [] },
			{
				badge: 'Password reset',
				buttonLabel: 'Choose a new password',
				note: 'This link expires in 60 minutes.',
				hideSettingsLink: true
			}
		);

		expect(result).toEqual({ ok: true });
		expect(server.commands).toContain('RCPT TO:<alice@example.com>');
		expect(server.commands).not.toContain('RCPT TO:<admin@example.com>');

		const [text, html] = decodeParts(server.data);
		expect(text).toContain('[Password reset] Reset your password');
		expect(html).toContain('>PASSWORD RESET</span>');
		expect(html).toContain('Choose a new password &rarr;');
		expect(html).toContain('This link expires in 60 minutes.');
		expect(html).not.toContain('Notification settings');
	});
});

describe('smtp helpers', () => {
	it('parses bare and named addresses and rejects header injection', () => {
		expect(parseAddress('a@b.c')).toEqual({ name: '', address: 'a@b.c' });
		expect(parseAddress('"Cine Phage" <a@b.c>')).toEqual({ name: 'Cine Phage', address: 'a@b.c' });
		expect(parseAddress('a@b.c\nBcc: x@y.z')).toBeNull();
		expect(parseAddress('nope')).toBeNull();
	});

	it('strips line breaks from the subject', () => {
		const built = buildMessage({ name: '', address: 'a@b.c' }, [{ name: '', address: 'd@e.f' }], {
			...message,
			title: 'Line one\r\nBcc: evil@x.y'
		});
		expect(built).toContain('Subject: Line one Bcc: evil@x.y');
		expect(built).not.toMatch(/^Bcc:/m);
	});
});
