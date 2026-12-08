import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WorkbenchEngine } from '@anything-agy/core';
import { createServerApp } from '../src/app.js';
import {
  hashTokenScrypt,
  loadDaemonConfig,
  SseTicketStore,
  verifyToken,
  type DaemonConfig,
} from '../src/daemon-config.js';

const RM_OPTIONS = { recursive: true, force: true, maxRetries: 5, retryDelay: 150 } as const;

describe('daemon-config & token verification', () => {
  let tmpHome: string;

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-daemon-cfg-'));
  });

  afterEach(async () => {
    await fs.rm(tmpHome, RM_OPTIONS);
  });

  it('hashes and verifies scrypt tokens and prioritizes envToken over authTokenHash', () => {
    const hash = hashTokenScrypt('secret-from-file');
    expect(hash).toMatch(/^scrypt:[0-9a-f]{32}:[0-9a-f]{128}$/);

    expect(verifyToken('secret-from-file', { authTokenHash: hash })).toBe(true);
    expect(verifyToken('wrong-secret', { authTokenHash: hash })).toBe(false);
    expect(verifyToken('anything', {})).toBe(false);

    // envToken overrides authTokenHash
    const cfg = { envToken: 'env-secret', authTokenHash: hash };
    expect(verifyToken('env-secret', cfg)).toBe(true);
    expect(verifyToken('secret-from-file', cfg)).toBe(false);
  });

  it('loads defaults when daemon.json is missing and respects env overrides without devOrigin in production', async () => {
    const missingPath = path.join(tmpHome, 'daemon.json');
    const cfg = await loadDaemonConfig(missingPath, {});
    expect(cfg.host).toBe('127.0.0.1');
    expect(cfg.port).toBe(4318);
    expect(cfg.idleTimeoutMs).toBe(900_000);
    expect(cfg.devOrigin).toBeUndefined();

    const devCfg = await loadDaemonConfig(missingPath, {
      NODE_ENV: 'development',
      AGY_WORKBENCH_PORT: '4999',
      AGY_WORKBENCH_TOKEN: 'tok-123',
    });
    expect(devCfg.port).toBe(4999);
    expect(devCfg.envToken).toBe('tok-123');
    expect(devCfg.devOrigin).toBe('http://localhost:5173');
  });

  it('issues single-use SSE tickets with expiration', async () => {
    const store = new SseTicketStore();
    const ticket = store.issue(500);
    expect(store.consume(ticket)).toBe(true);
    expect(store.consume(ticket)).toBe(false);

    const expired = store.issue(1);
    await new Promise((r) => setTimeout(r, 20));
    expect(store.consume(expired)).toBe(false);
  });
});

describe('apps/server security middleware & auth', () => {
  let tmpHome: string;
  let engine: WorkbenchEngine;
  const openApps: Array<{ close: () => Promise<void> }> = [];

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-sec-test-'));
    engine = new WorkbenchEngine({ homeDir: tmpHome });
  });

  afterEach(async () => {
    for (const app of openApps.splice(0)) {
      await app.close().catch(() => undefined);
    }
    await engine.shutdown().catch(() => undefined);
    await fs.rm(tmpHome, RM_OPTIONS);
  });

  function baseConfig(overrides?: Partial<DaemonConfig>): DaemonConfig {
    return {
      host: '127.0.0.1',
      port: 0,
      idleTimeoutMs: 900_000,
      ...overrides,
    };
  }

  it('rejects non-loopback Host headers with 403 FORBIDDEN (DNS Rebinding guard)', async () => {
    const app = await createServerApp({
      engine,
      config: baseConfig(),
      getAgyVersion: async () => '1.5.25',
    });
    openApps.push(app);

    const badHost = await app.inject({
      method: 'GET',
      url: '/api/v1/health',
      headers: { host: 'evil.example:4318' },
    });
    expect(badHost.statusCode).toBe(403);
    expect(badHost.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });

    const okLocalhost = await app.inject({
      method: 'GET',
      url: '/api/v1/health',
      headers: { host: 'localhost:4318' },
    });
    expect(okLocalhost.statusCode).toBe(200);

    const okIpv6 = await app.inject({
      method: 'GET',
      url: '/api/v1/health',
      headers: { host: '[::1]:4318' },
    });
    expect(okIpv6.statusCode).toBe(200);
  });

  it('rejects Sec-Fetch-Site: cross-site and untrusted Origins on state-changing requests', async () => {
    const prodApp = await createServerApp({
      engine,
      config: baseConfig(),
      getAgyVersion: async () => '1.5.25',
    });
    openApps.push(prodApp);

    const crossSiteGet = await prodApp.inject({
      method: 'GET',
      url: '/api/v1/health',
      headers: {
        host: '127.0.0.1:4318',
        'sec-fetch-site': 'cross-site',
      },
    });
    expect(crossSiteGet.statusCode).toBe(403);
    expect(crossSiteGet.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });

    const evilOriginPost = await prodApp.inject({
      method: 'POST',
      url: '/api/v1/profiles',
      headers: {
        host: '127.0.0.1:4318',
        origin: 'https://evil.example',
        'content-type': 'application/json',
      },
      payload: { id: 'p1', name: 'P1' },
    });
    expect(evilOriginPost.statusCode).toBe(403);
    expect(evilOriginPost.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });

    // In production (no devOrigin), http://localhost:5173 must be rejected
    const devOriginInProd = await prodApp.inject({
      method: 'POST',
      url: '/api/v1/profiles',
      headers: {
        host: '127.0.0.1:4318',
        origin: 'http://localhost:5173',
        'content-type': 'application/json',
      },
      payload: { id: 'p1', name: 'P1' },
    });
    expect(devOriginInProd.statusCode).toBe(403);

    // Same-origin in production is allowed
    const sameOriginPost = await prodApp.inject({
      method: 'POST',
      url: '/api/v1/profiles',
      headers: {
        host: '127.0.0.1:4318',
        origin: 'http://127.0.0.1:4318',
        'content-type': 'application/json',
      },
      payload: { id: 'p1', name: 'P1' },
    });
    expect(sameOriginPost.statusCode).toBe(201);

    // Explicit devOrigin allows http://localhost:5173
    const devApp = await createServerApp({
      engine,
      config: baseConfig({ devOrigin: 'http://localhost:5173' }),
      getAgyVersion: async () => '1.5.25',
    });
    openApps.push(devApp);

    const allowedDevOrigin = await devApp.inject({
      method: 'POST',
      url: '/api/v1/profiles',
      headers: {
        host: '127.0.0.1:4318',
        origin: 'http://localhost:5173',
        'content-type': 'application/json',
      },
      payload: { id: 'p2', name: 'P2' },
    });
    expect(allowedDevOrigin.statusCode).toBe(201);
  });

  it('enforces Bearer token auth with envToken precedence while keeping /health public', async () => {
    const fileHash = hashTokenScrypt('file-token');
    const app = await createServerApp({
      engine,
      config: baseConfig({
        envToken: 'env-token-priority',
        authTokenHash: fileHash,
      }),
      getAgyVersion: async () => '1.5.25',
    });
    openApps.push(app);

    const health = await app.inject({
      method: 'GET',
      url: '/api/v1/health',
      headers: { host: '127.0.0.1:4318' },
    });
    expect(health.statusCode).toBe(200);
    expect(health.json()).toEqual({
      status: 'ok',
      agyVersion: '1.5.25',
      authRequired: true,
      directoryPickerMode: expect.stringMatching(/^(native|browse)$/),
    });

    const unauth = await app.inject({
      method: 'GET',
      url: '/api/v1/profiles',
      headers: { host: '127.0.0.1:4318' },
    });
    expect(unauth.statusCode).toBe(401);
    expect(unauth.json()).toMatchObject({ error: { code: 'UNAUTHORIZED' } });

    // File token fails when envToken is set
    const fileTokenAttempt = await app.inject({
      method: 'GET',
      url: '/api/v1/profiles',
      headers: {
        host: '127.0.0.1:4318',
        authorization: 'Bearer file-token',
      },
    });
    expect(fileTokenAttempt.statusCode).toBe(401);

    const okAttempt = await app.inject({
      method: 'GET',
      url: '/api/v1/profiles',
      headers: {
        host: '127.0.0.1:4318',
        authorization: 'Bearer env-token-priority',
      },
    });
    expect(okAttempt.statusCode).toBe(200);
    expect(okAttempt.json()).toEqual({ profiles: [] });
  });

  it('issues single-use SSE ticket and rejects ticket reuse on real HTTP SSE connection', async () => {
    const app = await createServerApp({
      engine,
      config: baseConfig({ envToken: 'sse-secret' }),
      getAgyVersion: async () => '1.5.25',
    });
    openApps.push(app);

    await app.listen({ host: '127.0.0.1', port: 0 });
    const addr = app.server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    // Issuing ticket without Bearer token fails
    const unauthTicket = await fetch(`${baseUrl}/api/v1/auth/sse-ticket`, { method: 'POST' });
    expect(unauthTicket.status).toBe(401);

    const ticketRes = await fetch(`${baseUrl}/api/v1/auth/sse-ticket`, {
      method: 'POST',
      headers: { authorization: 'Bearer sse-secret' },
    });
    expect(ticketRes.status).toBe(200);
    const { ticket } = (await ticketRes.json()) as { ticket: string; expiresInMs: number };
    expect(typeof ticket).toBe('string');

    // First connection succeeds
    const ac = new AbortController();
    const firstSse = await fetch(`${baseUrl}/api/v1/events?ticket=${encodeURIComponent(ticket)}`, {
      signal: ac.signal,
    });
    expect(firstSse.status).toBe(200);
    expect(firstSse.headers.get('content-type')).toContain('text/event-stream');
    ac.abort();
    await firstSse.body?.cancel().catch(() => undefined);

    // Second connection reusing same ticket must fail with 401
    const reusedSse = await fetch(`${baseUrl}/api/v1/events?ticket=${encodeURIComponent(ticket)}`);
    expect(reusedSse.status).toBe(401);
    const errBody = (await reusedSse.json()) as { error: { code: string } };
    expect(errBody.error.code).toBe('UNAUTHORIZED');
  });
});
