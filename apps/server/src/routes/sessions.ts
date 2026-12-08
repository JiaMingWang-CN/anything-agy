import type { FastifyInstance } from 'fastify';
import {
  CreateSessionInputSchema,
  ForceQuerySchema,
  formatSseFrame,
  PromptInputSchema,
  SessionSourceSchema,
  SessionStatusSchema,
  SwitchSessionProfileInputSchema,
  UpdateSessionConfigInputSchema,
  type NormalizedSessionEvent,
  type SessionSource,
  type SessionStatus,
} from '@anything-agy/protocol';
import type { WorkbenchEngine } from '@anything-agy/core';

function parseQueryBoolean(val: unknown): boolean | undefined {
  if (val === true || val === 'true') return true;
  if (val === false || val === 'false') return false;
  return undefined;
}

function parseQueryNumber(val: unknown): number | undefined {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string' && val.trim().length > 0) {
    const n = Number(val);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

export function registerSessionRoutes(
  app: FastifyInstance,
  deps: {
    engine: WorkbenchEngine;
    registerSseCleanup: (cleanup: () => void) => () => void;
  },
): void {
  const { engine, registerSseCleanup } = deps;

  app.get('/api/v1/sessions', async (request) => {
    const query = (request.query ?? {}) as {
      profileId?: string;
      status?: string;
      source?: string;
    };
    let status: SessionStatus | undefined;
    if (query.status !== undefined && query.status !== '') {
      status = SessionStatusSchema.parse(query.status);
    }
    let source: SessionSource | undefined;
    if (query.source !== undefined && query.source !== '') {
      source = SessionSourceSchema.parse(query.source);
    }
    const sessions = engine.sessions.listSessions({
      ...(query.profileId !== undefined && query.profileId !== ''
        ? { profileId: query.profileId }
        : {}),
      ...(status !== undefined ? { status } : {}),
      ...(source !== undefined ? { source } : {}),
    });
    return { sessions };
  });

  app.post('/api/v1/sessions', async (request, reply) => {
    const body = CreateSessionInputSchema.parse(request.body);
    const session = await engine.createSession(body);
    return reply.code(201).send({ session });
  });

  app.get('/api/v1/sessions/:id', async (request) => {
    const { id } = request.params as { id: string };
    const session = engine.sessions.getSession(id);
    return { session };
  });

  app.delete('/api/v1/sessions/:id', async (request) => {
    const { id } = request.params as { id: string };
    const query = ForceQuerySchema.parse(request.query ?? {});
    await engine.deleteSession(id, { force: query.force });
    return { ok: true };
  });

  app.post('/api/v1/sessions/:id/close', async (request) => {
    const { id } = request.params as { id: string };
    const query = ForceQuerySchema.parse(request.query ?? {});
    const session = await engine.closeSession(id, { force: query.force });
    return { session };
  });

  app.get('/api/v1/sessions/:id/messages', async (request) => {
    const { id } = request.params as { id: string };
    const session = engine.sessions.getSession(id);
    const events = engine.sessions.listEvents(id);
    const approvals = engine.sessions.listApprovals({ sessionId: id });
    return { session, events, approvals };
  });

  app.post('/api/v1/sessions/:id/prompt', async (request, reply) => {
    const { id } = request.params as { id: string };
    const query = (request.query ?? {}) as {
      wait?: unknown;
      timeoutMs?: unknown;
      cancelOnDisconnect?: unknown;
    };
    const rawBody =
      request.body && typeof request.body === 'object' && !Array.isArray(request.body)
        ? (request.body as Record<string, unknown>)
        : {};

    const merged = {
      ...rawBody,
      ...(rawBody.wait === undefined && parseQueryBoolean(query.wait) !== undefined
        ? { wait: parseQueryBoolean(query.wait) }
        : {}),
      ...(rawBody.timeoutMs === undefined && parseQueryNumber(query.timeoutMs) !== undefined
        ? { timeoutMs: parseQueryNumber(query.timeoutMs) }
        : {}),
      ...(rawBody.cancelOnDisconnect === undefined &&
      parseQueryBoolean(query.cancelOnDisconnect) !== undefined
        ? { cancelOnDisconnect: parseQueryBoolean(query.cancelOnDisconnect) }
        : {}),
    };

    const input = PromptInputSchema.parse(merged);

    const ac = new AbortController();
    let responseFinished = false;
    const onClose = () => {
      if (!responseFinished) {
        ac.abort();
      }
    };
    reply.raw.on('close', onClose);

    try {
      const result = await engine.sendPrompt(id, {
        text: input.text,
        ...(input.images !== undefined ? { images: input.images } : {}),
        wait: input.wait,
        timeoutMs: input.timeoutMs,
        cancelOnDisconnect: input.cancelOnDisconnect,
        signal: ac.signal,
      });

      responseFinished = true;
      if (input.wait === true && 'timedOut' in result && result.timedOut === true) {
        return reply.code(202).send(result);
      }
      return reply.code(200).send(result);
    } finally {
      responseFinished = true;
      reply.raw.off('close', onClose);
    }
  });

  app.post('/api/v1/sessions/:id/cancel', async (request) => {
    const { id } = request.params as { id: string };
    await engine.cancelSession(id);
    return { ok: true };
  });

  app.patch('/api/v1/sessions/:id/config', async (request) => {
    const { id } = request.params as { id: string };
    const body = UpdateSessionConfigInputSchema.parse(request.body);
    const session = await engine.updateSessionConfig(id, body);
    return { session };
  });

  app.post('/api/v1/sessions/:id/switch-profile', async (request) => {
    const { id } = request.params as { id: string };
    const body = SwitchSessionProfileInputSchema.parse(request.body);
    const session = await engine.switchSessionProfile(id, body.profileId);
    return { session, forked: session.id !== id };
  });

  app.get('/api/v1/sessions/:id/context/files', async (request) => {
    const { id } = request.params as { id: string };
    const query = (request.query ?? {}) as {
      query?: string;
      kind?: string;
      limit?: string | number;
    };
    const kind =
      query.kind === 'file' || query.kind === 'directory' || query.kind === 'all'
        ? query.kind
        : 'all';
    const parsedLimit = parseQueryNumber(query.limit);
    const entries = await engine.searchSessionWorkspaceFiles(id, {
      ...(typeof query.query === 'string' ? { query: query.query } : {}),
      kind,
      ...(parsedLimit !== undefined ? { limit: parsedLimit } : {}),
    });
    return { entries };
  });

  app.get('/api/v1/sessions/:id/context/commands', async (request) => {
    const { id } = request.params as { id: string };
    const commands = await engine.listSessionCommands(id);
    return { commands };
  });

  app.get('/api/v1/sessions/:id/events', async (request, reply) => {
    const { id } = request.params as { id: string };
    engine.sessions.getSession(id);

    const query = (request.query ?? {}) as { afterSeq?: string };
    const lastEventIdRaw =
      typeof request.headers['last-event-id'] === 'string'
        ? request.headers['last-event-id'].trim()
        : undefined;
    const afterSeqRaw = typeof query.afterSeq === 'string' ? query.afterSeq.trim() : undefined;

    let afterSeq = 0;
    if (lastEventIdRaw && /^\d+$/.test(lastEventIdRaw)) {
      afterSeq = Number.parseInt(lastEventIdRaw, 10);
    } else if (afterSeqRaw && /^\d+$/.test(afterSeqRaw)) {
      afterSeq = Number.parseInt(afterSeqRaw, 10);
    }

    let replaying = true;
    let lastSentSeq = afterSeq;
    const buffered: NormalizedSessionEvent[] = [];
    let closed = false;
    let unregisterCleanup: (() => void) | undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let unsubscribe: (() => void) | undefined;

    const writeEvent = (ev: NormalizedSessionEvent) => {
      if (closed || reply.raw.destroyed || ev.seq <= lastSentSeq) {
        return;
      }
      lastSentSeq = ev.seq;
      reply.raw.write(
        formatSseFrame({
          id: ev.seq,
          event: ev.eventType,
          data: ev,
        }),
      );
    };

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

    // Subscribe BEFORE reading SQLite history so concurrent events are buffered and deduplicated.
    unsubscribe = engine.events.subscribeSession(id, (ev) => {
      if (closed) return;
      if (replaying) {
        buffered.push(ev);
      } else {
        writeEvent(ev);
      }
    });

    reply.hijack();
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    reply.raw.flushHeaders?.();
    reply.raw.write(': connected\n\n');

    unregisterCleanup = registerSseCleanup(cleanup);

    try {
      const history = engine.sessions.listEvents(id, { afterSeq });
      for (const ev of history) {
        writeEvent(ev);
      }
      for (const ev of buffered) {
        writeEvent(ev);
      }
      buffered.length = 0;
      replaying = false;
    } catch {
      cleanup();
      return;
    }

    heartbeat = setInterval(() => {
      if (closed || reply.raw.destroyed) return;
      reply.raw.write(': ping\n\n');
    }, 15_000);
    heartbeat.unref?.();

    request.raw.on('close', cleanup);
    reply.raw.on('close', cleanup);
  });
}
