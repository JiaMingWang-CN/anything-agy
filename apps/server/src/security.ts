import type { FastifyInstance } from 'fastify';
import { AppError } from '@anything-agy/protocol';
import { verifyToken, type DaemonConfig, type SseTicketStore } from './daemon-config.js';

const ALLOWED_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const SAFE_HTTP_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

interface ParsedHost {
  hostname: string;
  port?: string;
}

function parseHostHeader(rawHost: string): ParsedHost | null {
  const trimmed = rawHost.trim();
  if (!trimmed || /[\s/@\\]/.test(trimmed)) {
    return null;
  }

  if (trimmed === '::1') {
    return { hostname: '::1' };
  }

  const ipv6Match = /^\[([^\]]+)\](?::(\d+))?$/.exec(trimmed);
  if (ipv6Match) {
    const hostname = ipv6Match[1]?.toLowerCase() ?? '';
    const port = ipv6Match[2];
    return { hostname, ...(port !== undefined ? { port } : {}) };
  }

  const hostPortMatch = /^([^:]+)(?::(\d+))?$/.exec(trimmed);
  if (!hostPortMatch) {
    return null;
  }

  const hostname = hostPortMatch[1]?.toLowerCase() ?? '';
  const port = hostPortMatch[2];
  return { hostname, ...(port !== undefined ? { port } : {}) };
}

function isSameOriginAsHost(originHeader: string, hostHeader: string): boolean {
  let originUrl: URL;
  try {
    originUrl = new URL(originHeader);
  } catch {
    return false;
  }

  if (originUrl.protocol !== 'http:' || originUrl.username !== '' || originUrl.password !== '') {
    return false;
  }

  const hostParts = parseHostHeader(hostHeader);
  if (!hostParts) {
    return false;
  }

  const originHostname = originUrl.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (originHostname !== hostParts.hostname) {
    return false;
  }

  const originPort = originUrl.port || '80';
  const hostPort = hostParts.port || '80';
  return originPort === hostPort;
}

function hasCrossSiteFetchHeader(val: string | string[] | undefined): boolean {
  if (val === undefined) {
    return false;
  }
  const values = Array.isArray(val) ? val : [val];
  return values.some((item) => item.trim().toLowerCase() === 'cross-site');
}

function extractBearerToken(authHeader: string | undefined): string | null {
  if (!authHeader) {
    return null;
  }
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  return match?.[1]?.trim() ?? null;
}

export function isAuthRequired(config: Pick<DaemonConfig, 'envToken' | 'authTokenHash'>): boolean {
  return Boolean(
    (config.envToken !== undefined && config.envToken.length > 0) ||
      (config.authTokenHash !== undefined && config.authTokenHash.length > 0),
  );
}

/**
 * Registers loopback Host validation, Sec-Fetch-Site/Origin CSRF protection,
 * and Bearer / single-use SSE ticket authentication on the Fastify instance.
 */
export function registerSecurityMiddleware(
  app: FastifyInstance,
  config: DaemonConfig,
  ticketStore: SseTicketStore,
): void {
  app.addHook('onRequest', async (request, reply) => {
    const rawHost = typeof request.headers.host === 'string' ? request.headers.host : '';
    const parsedHost = parseHostHeader(rawHost);
    if (!parsedHost || !ALLOWED_LOOPBACK_HOSTS.has(parsedHost.hostname)) {
      throw new AppError('FORBIDDEN', 'Invalid Host header');
    }

    if (hasCrossSiteFetchHeader(request.headers['sec-fetch-site'])) {
      throw new AppError('FORBIDDEN', 'Cross-site requests are forbidden');
    }

    const origin = typeof request.headers.origin === 'string' ? request.headers.origin : undefined;
    const isDevCorsOrigin = Boolean(config.devOrigin && origin === config.devOrigin);

    if (isDevCorsOrigin && config.devOrigin) {
      reply.header('Access-Control-Allow-Origin', config.devOrigin);
      reply.header('Vary', 'Origin');
      reply.header('Access-Control-Allow-Headers', 'Authorization, Content-Type, Last-Event-ID');
      reply.header('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');

      if (request.method === 'OPTIONS') {
        return reply.code(204).send();
      }
    }

    if (!SAFE_HTTP_METHODS.has(request.method) && origin !== undefined) {
      if (!isDevCorsOrigin && !isSameOriginAsHost(origin, rawHost)) {
        throw new AppError('FORBIDDEN', 'Untrusted Origin header');
      }
    }

    const urlPath = request.url.split('?')[0] ?? '/';
    const isApiRoute = urlPath === '/api/v1' || urlPath.startsWith('/api/v1/');
    if (!isApiRoute || request.method === 'OPTIONS') {
      return;
    }

    if ((request.method === 'GET' || request.method === 'HEAD') && urlPath === '/api/v1/health') {
      return;
    }

    if (!isAuthRequired(config)) {
      return;
    }

    const authHeader =
      typeof request.headers.authorization === 'string' ? request.headers.authorization : undefined;
    const bearer = extractBearerToken(authHeader);

    if (authHeader !== undefined) {
      if (!bearer || !verifyToken(bearer, config)) {
        throw new AppError('UNAUTHORIZED', 'Invalid bearer token');
      }
      return;
    }

    const isSseEndpoint =
      request.method === 'GET' &&
      (urlPath === '/api/v1/events' || /^\/api\/v1\/sessions\/[^/]+\/events$/.test(urlPath));

    if (isSseEndpoint) {
      const search = new URL(request.url, 'http://127.0.0.1').searchParams;
      const ticket = search.get('ticket') ?? '';
      if (ticketStore.consume(ticket)) {
        return;
      }
      throw new AppError('UNAUTHORIZED', 'Invalid or expired SSE ticket');
    }

    throw new AppError('UNAUTHORIZED', 'Authentication required');
  });
}
