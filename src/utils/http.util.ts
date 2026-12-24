import { createHash, timingSafeEqual } from 'node:crypto';
import type { Server } from 'node:http';
import cors from 'cors';
import express from 'express';
import type { Express, NextFunction, Request, Response } from 'express';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { Logger } from './logger.util.js';

const httpLogger = Logger.forContext('utils/http.util.ts');

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 3000;
const MIN_TOKEN_LENGTH = 16;

export type HttpOptions = {
	host: string;
	port: number;
	/** Bearer token every /mcp request must carry; null when the server is local only. */
	token: string | null;
};

/** True for a name or address that only this machine can reach. */
export function isLoopback(hostname: string): boolean {
	const name = hostname.toLowerCase().replace(/^\[(.*)\]$/, '$1');
	return (
		name === 'localhost' ||
		name === '::1' ||
		/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(name)
	);
}

/**
 * Read the HTTP settings. The tools act with the operator's own credentials, so the server is
 * reachable from this machine only, unless it is opened on purpose and protected by a token.
 */
export function resolveHttpOptions(
	env: Record<string, string | undefined> = process.env,
): HttpOptions {
	const host = env.MCP_HTTP_HOST?.trim() || DEFAULT_HOST;
	const token = env.MCP_HTTP_TOKEN?.trim() || null;
	const port = Number(env.PORT?.trim() || DEFAULT_PORT);

	if (!Number.isInteger(port) || port < 0 || port > 65535) {
		throw new Error(`PORT is not a valid port: ${env.PORT}`);
	}
	if (token && token.length < MIN_TOKEN_LENGTH) {
		throw new Error(
			`MCP_HTTP_TOKEN must be at least ${MIN_TOKEN_LENGTH} characters long`,
		);
	}
	if (!token && !isLoopback(host)) {
		throw new Error(
			`MCP_HTTP_HOST=${host} opens this server to other machines. Set MCP_HTTP_TOKEN to a long random secret as well, or remove MCP_HTTP_HOST.`,
		);
	}

	return { host, port, token };
}

function hostnameOf(url: string): string | null {
	try {
		return new URL(url).hostname;
	} catch {
		return null;
	}
}

function sameSecret(given: string, expected: string): boolean {
	const digest = (value: string) =>
		createHash('sha256').update(value).digest();
	return timingSafeEqual(digest(given), digest(expected));
}

/**
 * Without a token, only this machine may ask: a web page the user has open is refused by its
 * Origin, and one that points its own name at this machine (DNS rebinding) by its Host.
 */
function localOnly(req: Request, res: Response, next: NextFunction): void {
	const { host, origin } = req.headers;
	const hostName = host ? hostnameOf(`http://${host}`) : null;
	const originName = origin ? hostnameOf(origin) : null;

	if (!hostName || !isLoopback(hostName)) {
		httpLogger.warn(`Refused a request for host: ${host}`);
		res.status(403).json({ error: 'Forbidden: unknown Host' });
		return;
	}
	if (origin !== undefined && (!originName || !isLoopback(originName))) {
		httpLogger.warn(`Refused a request from origin: ${origin}`);
		res.status(403).json({ error: 'Forbidden: unknown Origin' });
		return;
	}
	next();
}

function requireToken(token: string) {
	return (req: Request, res: Response, next: NextFunction): void => {
		const given = /^Bearer +(\S+)$/i.exec(
			req.headers.authorization ?? '',
		)?.[1];
		if (given && sameSecret(given, token)) {
			next();
			return;
		}
		res.status(401)
			.set('WWW-Authenticate', 'Bearer')
			.json({ error: 'Unauthorized' });
	};
}

/**
 * The HTTP app. Every request gets a server and a transport of its own, so that two clients can
 * never receive each other's answers.
 */
export function createHttpApp(
	options: HttpOptions,
	createServer: () => McpServer,
	healthMessage: string,
): Express {
	const app = express();
	if (!options.token) app.use(localOnly);
	app.use(cors({ origin: true }));

	app.get('/', (_req: Request, res: Response) => {
		res.send(healthMessage);
	});

	if (options.token) app.use('/mcp', requireToken(options.token));
	app.use(express.json({ limit: '4mb' }));

	app.post('/mcp', async (req: Request, res: Response) => {
		const server = createServer();
		const transport = new StreamableHTTPServerTransport({
			sessionIdGenerator: undefined,
		});
		res.on('close', () => {
			void transport.close();
			void server.close();
		});
		try {
			await server.connect(transport);
			await transport.handleRequest(req, res, req.body);
		} catch (err) {
			httpLogger.error('Error handling an MCP request', err);
			if (!res.headersSent) {
				res.status(500).json({ error: 'Internal Server Error' });
			}
		}
	});

	app.all('/mcp', (_req: Request, res: Response) => {
		res.status(405).set('Allow', 'POST').json({
			error: 'Method Not Allowed',
		});
	});

	return app;
}

/** Listen on the configured address, and fail loudly when it cannot be used. */
export function listen(app: Express, options: HttpOptions): Promise<Server> {
	return new Promise((resolve, reject) => {
		const server = app.listen(options.port, options.host);
		server.once('listening', () => resolve(server));
		server.once('error', reject);
	});
}
