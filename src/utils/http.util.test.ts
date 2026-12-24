import { request } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from '@jest/globals';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
	createHttpApp,
	isLoopback,
	listen,
	resolveHttpOptions,
} from './http.util.js';

const TOKEN = 'a-long-enough-test-token';
const LIST = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });

function createServer(): McpServer {
	const server = new McpServer({ name: 'test', version: '0.0.0' });
	server.registerTool('ping', { description: 'test' }, async () => ({
		content: [{ type: 'text', text: 'pong' }],
	}));
	return server;
}

describe('http.util', () => {
	let running: Server | null = null;

	async function start(env: Record<string, string> = {}) {
		const options = resolveHttpOptions({ PORT: '0', ...env });
		running = await listen(
			createHttpApp(options, createServer, 'running'),
			options,
		);
		return running.address() as AddressInfo;
	}

	function ask(
		headers: Record<string, string> = {},
		{ method = 'POST', path = '/mcp', body = LIST } = {},
	): Promise<{
		status: number;
		body: string;
		headers: Record<string, unknown>;
	}> {
		const { port } = running!.address() as AddressInfo;
		return new Promise((resolve, reject) => {
			const req = request(
				{
					host: '127.0.0.1',
					port,
					method,
					path,
					headers: {
						'Content-Type': 'application/json',
						Accept: 'application/json, text/event-stream',
						...headers,
					},
				},
				(res) => {
					let text = '';
					res.on('data', (chunk) => (text += chunk));
					res.on('end', () =>
						resolve({
							status: res.statusCode ?? 0,
							body: text,
							headers: res.headers,
						}),
					);
				},
			);
			req.on('error', reject);
			req.end(method === 'POST' ? body : undefined);
		});
	}

	afterEach(async () => {
		running?.closeAllConnections();
		await new Promise<void>((resolve) =>
			running ? running.close(() => resolve()) : resolve(),
		);
		running = null;
	});

	describe('settings', () => {
		it('stay on this machine by default', () => {
			expect(resolveHttpOptions({})).toEqual({
				host: '127.0.0.1',
				port: 3000,
				token: null,
			});
		});

		it('refuse to open to other machines without a token', () => {
			for (const host of ['0.0.0.0', '::', '192.168.1.5', 'my-server']) {
				expect(() =>
					resolveHttpOptions({ MCP_HTTP_HOST: host }),
				).toThrow('MCP_HTTP_TOKEN');
				expect(() =>
					resolveHttpOptions({
						MCP_HTTP_HOST: host,
						MCP_HTTP_TOKEN: '  ',
					}),
				).toThrow('MCP_HTTP_TOKEN');
			}
			expect(
				resolveHttpOptions({
					MCP_HTTP_HOST: '0.0.0.0',
					MCP_HTTP_TOKEN: TOKEN,
				}).host,
			).toBe('0.0.0.0');
		});

		it('refuse a short token and a bad port', () => {
			expect(() =>
				resolveHttpOptions({ MCP_HTTP_TOKEN: 'short' }),
			).toThrow('at least');
			expect(() => resolveHttpOptions({ PORT: 'abc' })).toThrow('PORT');
		});

		it('know what is local', () => {
			for (const name of ['localhost', '127.0.0.1', '127.8.8.8', '[::1]'])
				expect(isLoopback(name)).toBe(true);
			for (const name of [
				'0.0.0.0',
				'localhost.evil.example',
				'127.0.0.1.evil.example',
				'evil.example',
				'',
			])
				expect(isLoopback(name)).toBe(false);
		});
	});

	describe('without a token', () => {
		it('listens on this machine only', async () => {
			expect((await start()).address).toBe('127.0.0.1');
		});

		it('answers local clients, again and again', async () => {
			await start();
			for (const headers of <Record<string, string>[]>[
				{},
				{ Origin: 'http://localhost:6274' },
				{ Host: 'localhost:3000' },
				{ Host: '[::1]:3000' },
			]) {
				const res = await ask(headers);
				expect(res.status).toBe(200);
				expect(res.body).toContain('ping');
			}
		});

		it('refuses web pages and foreign hosts', async () => {
			await start();
			for (const headers of <Record<string, string>[]>[
				{ Origin: 'https://evil.example' },
				{ Origin: 'http://localhost.evil.example' },
				{ Origin: 'null' },
				{ Host: 'evil.example' },
				{ Host: '127.0.0.1.evil.example:3000' },
			]) {
				const res = await ask(headers);
				expect(res.status).toBe(403);
				expect(res.body).not.toContain('ping');
				expect(
					res.headers['access-control-allow-origin'],
				).toBeUndefined();
			}
			const preflight = await ask(
				{
					Origin: 'https://evil.example',
					'Access-Control-Request-Method': 'POST',
				},
				{ method: 'OPTIONS' },
			);
			expect(preflight.status).toBe(403);
		});

		it('gives each of two simultaneous clients its own answer', async () => {
			await start();
			const answers = await Promise.all(
				Array.from({ length: 10 }, () => ask()),
			);
			for (const res of answers) {
				expect(res.status).toBe(200);
				expect(res.body).toContain('ping');
			}
		});

		it('answers 405 to anything but POST', async () => {
			await start();
			expect((await ask({}, { method: 'GET' })).status).toBe(405);
			expect((await ask({}, { method: 'DELETE' })).status).toBe(405);
		});
	});

	describe('with a token', () => {
		it('refuses every request without it', async () => {
			await start({ MCP_HTTP_HOST: '0.0.0.0', MCP_HTTP_TOKEN: TOKEN });
			for (const headers of <Record<string, string>[]>[
				{},
				{ Authorization: TOKEN },
				{ Authorization: 'Bearer wrong-token-wrong-token' },
				{ Authorization: `Bearer ${TOKEN}x` },
				{ Authorization: `Basic ${TOKEN}` },
			]) {
				const res = await ask(headers);
				expect(res.status).toBe(401);
				expect(res.body).not.toContain('ping');
			}
			expect((await ask({}, { path: '/MCP/' })).status).toBe(401);
		});

		it('answers whoever holds it, under any host name', async () => {
			await start({ MCP_HTTP_HOST: '0.0.0.0', MCP_HTTP_TOKEN: TOKEN });
			const res = await ask({
				Authorization: `Bearer ${TOKEN}`,
				Host: 'mcp.my-company.example',
			});
			expect(res.status).toBe(200);
			expect(res.body).toContain('ping');
		});
	});

	it('fails loudly when the port is taken', async () => {
		const { port } = await start();
		const options = resolveHttpOptions({ PORT: String(port) });
		await expect(
			listen(createHttpApp(options, createServer, ''), options),
		).rejects.toThrow('EADDRINUSE');
	});
});
