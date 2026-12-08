import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import {
  AppError,
  ApprovalStatusSchema,
  formatSseFrame,
  ResolveApprovalInputSchema,
  type ApprovalStatus,
} from '@anything-agy/protocol';
import type { WorkbenchEngine } from '@anything-agy/core';
import type { DaemonConfig, SseTicketStore } from '../daemon-config.js';
import {
  defaultPickDirectory,
  runDefaultPickDirectory,
  runPickerProcess,
  type DirectoryPickerMode,
  type PickDirectoryFn,
} from '../directory-picker.js';
import { isAuthRequired } from '../security.js';

export { defaultPickDirectory, runDefaultPickDirectory, runPickerProcess };
export type { DirectoryPickerMode, PickDirectoryFn };

function isErrnoException(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && 'code' in err;
}

export async function detectAgyVersion(agyBinPath?: string): Promise<string | null> {
  const bin = agyBinPath ?? process.env.AGY_BIN ?? 'agy';
  return new Promise((resolve) => {
    let settled = false;
    const child = spawn(bin, ['--version'], {
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });

    let stdout = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      resolve(null);
    }, 3000);
    timer.unref?.();

    child.on('error', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(null);
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        resolve(null);
        return;
      }
      const firstLine = stdout.split(/\r?\n/)[0]?.trim() ?? '';
      resolve(firstLine.length > 0 ? firstLine : null);
    });
  });
}

async function listFilesystemRoots(): Promise<
  Array<{ name: string; path: string; isDirectory: true }>
> {
  if (process.platform === 'win32') {
    const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('');
    const checks = await Promise.all(
      letters.map(async (letter) => {
        const root = `${letter}:\\`;
        try {
          await fs.access(root);
          return { name: root, path: root, isDirectory: true as const };
        } catch {
          return null;
        }
      }),
    );
    return checks.filter((item): item is NonNullable<typeof item> => item !== null);
  }

  const candidates = Array.from(new Set(['/', os.homedir()]));
  const entries: Array<{ name: string; path: string; isDirectory: true }> = [];
  for (const dir of candidates) {
    try {
      const stat = await fs.stat(dir);
      if (stat.isDirectory()) {
        entries.push({ name: dir, path: dir, isDirectory: true });
      }
    } catch {
      // Ignore inaccessible root
    }
  }
  return entries;
}

export function registerSystemRoutes(
  app: FastifyInstance,
  deps: {
    engine: WorkbenchEngine;
    config: DaemonConfig;
    ticketStore: SseTicketStore;
    getAgyVersion: () => Promise<string | null>;
    registerSseCleanup: (cleanup: () => void) => () => void;
    directoryPickerMode: DirectoryPickerMode;
    pickDirectory?: PickDirectoryFn;
  },
): void {
  const {
    engine,
    config,
    ticketStore,
    getAgyVersion,
    registerSseCleanup,
    directoryPickerMode,
  } = deps;
  const customPickDirectory = deps.pickDirectory;

  app.get('/api/v1/health', async () => {
    const agyVersion = await getAgyVersion();
    return {
      status: 'ok' as const,
      agyVersion,
      authRequired: isAuthRequired(config),
      directoryPickerMode,
    };
  });

  app.post('/api/v1/auth/sse-ticket', async () => {
    const ttlMs = 30_000;
    const ticket = ticketStore.issue(ttlMs);
    return {
      ticket,
      expiresInMs: ttlMs,
    };
  });

  app.get('/api/v1/fs/list', async (request) => {
    const query = (request.query ?? {}) as { path?: string };
    const rawPath = typeof query.path === 'string' ? query.path.trim() : '';

    if (!rawPath) {
      const entries = await listFilesystemRoots();
      return {
        currentPath: null,
        parentPath: null,
        entries,
      };
    }

    const resolved = path.resolve(rawPath);
    let stat;
    try {
      stat = await fs.stat(resolved);
    } catch (err) {
      if (isErrnoException(err) && err.code === 'ENOENT') {
        throw new AppError('NOT_FOUND', `Directory not found: "${rawPath}"`);
      }
      throw err;
    }

    if (!stat.isDirectory()) {
      throw new AppError('VALIDATION_ERROR', `Path is not a directory: "${rawPath}"`);
    }

    const dirEntries = await fs.readdir(resolved, { withFileTypes: true });
    const entries: Array<{ name: string; path: string; isDirectory: true }> = [];
    for (const entry of dirEntries) {
      if (entry.isDirectory()) {
        entries.push({
          name: entry.name,
          path: path.join(resolved, entry.name),
          isDirectory: true,
        });
      }
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    const parent = path.dirname(resolved);
    const parentPath = parent !== resolved ? parent : null;

    return {
      currentPath: resolved,
      parentPath,
      entries,
    };
  });

  app.post('/api/v1/fs/pick-directory', async (request, reply) => {
    const rawBody =
      request.body && typeof request.body === 'object' && !Array.isArray(request.body)
        ? (request.body as { initialPath?: unknown; title?: unknown })
        : {};
    const initialPath =
      typeof rawBody.initialPath === 'string' && rawBody.initialPath.trim().length > 0
        ? rawBody.initialPath.trim()
        : undefined;
    const title =
      typeof rawBody.title === 'string' && rawBody.title.trim().length > 0
        ? rawBody.title.trim()
        : undefined;

    const pickerOpts = {
      ...(initialPath !== undefined ? { initialPath } : {}),
      ...(title !== undefined ? { title } : {}),
    };

    if (customPickDirectory) {
      return customPickDirectory(pickerOpts);
    }

    const abortController = new AbortController();
    const onAborted = () => {
      abortController.abort();
    };
    const onClose = () => {
      if (!reply.raw.writableEnded) {
        abortController.abort();
      }
    };
    request.raw.on('aborted', onAborted);
    reply.raw.on('close', onClose);

    try {
      return await runDefaultPickDirectory(pickerOpts, { signal: abortController.signal });
    } finally {
      request.raw.off('aborted', onAborted);
      reply.raw.off('close', onClose);
    }
  });

  app.get('/api/v1/host/plugins', async () => {
    const plugins = await engine.plugins.listHostPlugins();
    return { plugins };
  });

  app.get('/api/v1/approvals', async (request) => {
    const query = (request.query ?? {}) as {
      status?: string;
      sessionId?: string;
      profileId?: string;
    };
    let status: ApprovalStatus | undefined;
    if (query.status !== undefined && query.status !== '') {
      status = ApprovalStatusSchema.parse(query.status);
    }
    const approvals = engine.sessions.listApprovals({
      ...(status !== undefined ? { status } : {}),
      ...(query.sessionId !== undefined && query.sessionId !== ''
        ? { sessionId: query.sessionId }
        : {}),
      ...(query.profileId !== undefined && query.profileId !== ''
        ? { profileId: query.profileId }
        : {}),
    });
    return { approvals };
  });

  app.post('/api/v1/approvals/:approvalId/resolve', async (request) => {
    const { approvalId } = request.params as { approvalId: string };
    const body = ResolveApprovalInputSchema.parse(request.body);
    const approval = engine.resolveApproval(approvalId, body.optionId);
    return { approval };
  });

  app.get('/api/v1/events', async (request, reply) => {
    const query = (request.query ?? {}) as { profileId?: string; sessionId?: string };
    const filterProfileId =
      typeof query.profileId === 'string' && query.profileId.trim().length > 0
        ? query.profileId.trim()
        : undefined;
    const filterSessionId =
      typeof query.sessionId === 'string' && query.sessionId.trim().length > 0
        ? query.sessionId.trim()
        : undefined;

    reply.hijack();
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    reply.raw.flushHeaders?.();
    reply.raw.write(': connected\n\n');

    let closed = false;
    let unregisterCleanup: (() => void) | undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let unsubscribe: (() => void) | undefined;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (heartbeat !== undefined) {
        clearInterval(heartbeat);
        heartbeat = undefined;
      }
      unsubscribe?.();
      unregisterCleanup?.();
      if (!reply.raw.destroyed) {
        reply.raw.end();
      }
    };

    const matchesFilter = (
      ev: Parameters<Parameters<typeof engine.events.subscribeAll>[0]>[0],
    ): boolean => {
      if (!filterProfileId && !filterSessionId) {
        return true;
      }
      if (ev.type === 'session_event') {
        if (filterSessionId && ev.event.sessionId !== filterSessionId) {
          return false;
        }
        if (filterProfileId) {
          try {
            const session = engine.sessions.getSession(ev.event.sessionId);
            if (session.profileId !== filterProfileId) {
              return false;
            }
          } catch {
            return false;
          }
        }
        return true;
      }
      if (ev.type === 'approval_requested' || ev.type === 'approval_resolved') {
        if (filterSessionId && ev.approval.sessionId !== filterSessionId) {
          return false;
        }
        if (filterProfileId && ev.approval.profileId !== filterProfileId) {
          return false;
        }
        return true;
      }
      if (ev.type === 'profile_status') {
        if (filterSessionId) {
          return false;
        }
        if (filterProfileId && ev.profileId !== filterProfileId) {
          return false;
        }
        return true;
      }
      return true;
    };

    unregisterCleanup = registerSseCleanup(cleanup);
    unsubscribe = engine.events.subscribeAll((ev) => {
      if (closed || reply.raw.destroyed) return;
      if (!matchesFilter(ev)) return;
      reply.raw.write(formatSseFrame({ event: ev.type, data: ev }));
    });

    heartbeat = setInterval(() => {
      if (closed || reply.raw.destroyed) return;
      reply.raw.write(': ping\n\n');
    }, 15_000);
    heartbeat.unref?.();

    request.raw.on('close', cleanup);
    reply.raw.on('close', cleanup);
  });
}
