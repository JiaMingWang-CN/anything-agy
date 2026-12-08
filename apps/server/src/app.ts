import fsSync from 'node:fs';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import { AppError } from '@anything-agy/protocol';
import type { WorkbenchEngine } from '@anything-agy/core';
import { SseTicketStore, type DaemonConfig } from './daemon-config.js';
import {
  detectDirectoryPickerMode,
  type DirectoryPickerMode,
  type PickDirectoryFn,
} from './directory-picker.js';
import { registerProfileRoutes } from './routes/profiles.js';
import { registerSessionRoutes } from './routes/sessions.js';
import { detectAgyVersion, registerSystemRoutes } from './routes/system.js';
import { registerSecurityMiddleware } from './security.js';

export interface CreateServerAppDeps {
  engine: WorkbenchEngine;
  config: DaemonConfig;
  getAgyVersion?: () => Promise<string | null>;
  pickDirectory?: PickDirectoryFn;
  directoryPickerMode?: DirectoryPickerMode;
}

function isFastifyValidationError(err: unknown): err is { statusCode: number; message: string } {
  return (
    typeof err === 'object' &&
    err !== null &&
    'statusCode' in err &&
    typeof (err as { statusCode: unknown }).statusCode === 'number'
  );
}

interface ZodErrorLike extends Error {
  name: 'ZodError';
  issues: unknown[];
  flatten: () => unknown;
}

function isZodError(err: unknown): err is ZodErrorLike {
  return (
    err instanceof Error &&
    err.name === 'ZodError' &&
    'issues' in err &&
    typeof (err as { flatten?: unknown }).flatten === 'function'
  );
}

/**
 * Builds the Fastify daemon application with security middleware,
 * `/api/v1/*` REST + SSE endpoints, and optional static web asset hosting.
 */
export async function createServerApp(deps: CreateServerAppDeps): Promise<FastifyInstance> {
  const { engine, config } = deps;
  const getAgyVersion = deps.getAgyVersion ?? (() => detectAgyVersion(config.agyBinPath));
  const directoryPickerMode =
    deps.directoryPickerMode ??
    (deps.pickDirectory
      ? 'native'
      : await detectDirectoryPickerMode({ bindHost: config.host }));
  const ticketStore = new SseTicketStore();

  const app = Fastify({
    logger: false,
    bodyLimit: 25 * 1024 * 1024,
  });

  const activeSseCleanups = new Set<() => void>();
  const registerSseCleanup = (cleanup: () => void): (() => void) => {
    activeSseCleanups.add(cleanup);
    return () => {
      activeSseCleanups.delete(cleanup);
    };
  };

  app.addHook('onClose', async () => {
    for (const cleanup of [...activeSseCleanups]) {
      try {
        cleanup();
      } catch {
        // Ignore SSE cleanup errors on shutdown
      }
    }
    activeSseCleanups.clear();
  });

  app.setErrorHandler((err, _request, reply) => {
    if (err instanceof AppError) {
      return reply.code(err.statusCode).send({
        error: {
          code: err.code,
          message: err.message,
          ...(err.details !== undefined ? { details: err.details } : {}),
        },
      });
    }

    if (isZodError(err)) {
      return reply.code(400).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Validation failed',
          details: err.flatten(),
        },
      });
    }

    if (isFastifyValidationError(err) && err.statusCode >= 400 && err.statusCode < 500) {
      const code = err.statusCode === 404 ? 'NOT_FOUND' : 'VALIDATION_ERROR';
      return reply.code(err.statusCode).send({
        error: {
          code,
          message: err.message || 'Bad request',
        },
      });
    }

    return reply.code(500).send({
      error: {
        code: 'INTERNAL_ERROR',
        message: err instanceof Error ? err.message : 'Internal server error',
      },
    });
  });

  registerSecurityMiddleware(app, config, ticketStore);

  registerSystemRoutes(app, {
    engine,
    config,
    ticketStore,
    getAgyVersion,
    registerSseCleanup,
    directoryPickerMode,
    ...(deps.pickDirectory !== undefined ? { pickDirectory: deps.pickDirectory } : {}),
  });
  registerProfileRoutes(app, engine);
  registerSessionRoutes(app, {
    engine,
    registerSseCleanup,
  });

  const resolvedWebDistDir = config.webDistDir ? path.resolve(config.webDistDir) : undefined;
  let hasStaticWeb = false;
  let hasIndexHtml = false;
  if (resolvedWebDistDir) {
    try {
      const stat = fsSync.statSync(resolvedWebDistDir);
      if (stat.isDirectory()) {
        hasStaticWeb = true;
        hasIndexHtml = fsSync.existsSync(path.join(resolvedWebDistDir, 'index.html'));
        await app.register(fastifyStatic, {
          root: resolvedWebDistDir,
        });
      }
    } catch {
      hasStaticWeb = false;
      hasIndexHtml = false;
    }
  }

  app.setNotFoundHandler((request, reply) => {
    const urlPath = request.url.split('?')[0] ?? '/';
    const isAssetOrFile =
      urlPath.startsWith('/assets/') || /\.[a-zA-Z0-9]+$/.test(urlPath);
    if (urlPath === '/api' || urlPath.startsWith('/api/') || isAssetOrFile) {
      return reply.code(404).send({
        error: {
          code: 'NOT_FOUND',
          message: 'Route not found',
        },
      });
    }

    if (hasStaticWeb && hasIndexHtml && (request.method === 'GET' || request.method === 'HEAD')) {
      return reply.sendFile('index.html');
    }

    return reply.code(404).send({
      error: {
        code: 'NOT_FOUND',
        message: 'Route not found',
      },
    });
  });

  return app;
}
