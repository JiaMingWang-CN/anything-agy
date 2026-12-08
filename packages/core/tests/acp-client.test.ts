import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppError } from '@anything-agy/protocol';
import { AcpClient, type AcpServerPermissionRequest, type AcpSessionUpdate } from '../src/index.js';

interface FakeChildProcess extends EventEmitter {
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  pid: number;
  killed: boolean;
  kill: ReturnType<typeof vi.fn>;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
}

function createFakeChild(pid = 43210): FakeChildProcess {
  const emitter = new EventEmitter() as FakeChildProcess;
  emitter.stdin = new PassThrough();
  emitter.stdout = new PassThrough();
  emitter.stderr = new PassThrough();
  emitter.pid = pid;
  emitter.killed = false;
  emitter.exitCode = null;
  emitter.signalCode = null;
  emitter.kill = vi.fn((_signal?: NodeJS.Signals | number) => {
    emitter.killed = true;
    return true;
  });
  return emitter;
}

function collectFrames(stream: PassThrough): Array<Record<string, unknown>> {
  const frames: Array<Record<string, unknown>> = [];
  let buf = '';
  stream.on('data', (chunk: Buffer | string) => {
    buf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    const parts = buf.split('\n');
    buf = parts.pop() ?? '';
    for (const line of parts) {
      const trimmed = line.replace(/\r$/, '').trim();
      if (trimmed) {
        frames.push(JSON.parse(trimmed) as Record<string, unknown>);
      }
    }
  });
  return frames;
}

describe('AcpClient', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('parses split chunks, coalesced frames, CRLF, and ignores non-JSON noise lines', async () => {
    const child = createFakeChild();
    const spawnFn = vi.fn(() => child as unknown as ChildProcessWithoutNullStreams) as unknown as typeof import('node:child_process').spawn;
    const updates: AcpSessionUpdate[] = [];
    const sent = collectFrames(child.stdin);

    const client = new AcpClient({
      command: 'agy',
      args: ['acp'],
      cwd: 'C:\\repo',
      spawnFn,
      onSessionUpdate: (ev) => updates.push(ev),
    });

    const initPromise = client.initialize();
    await new Promise((r) => setTimeout(r, 0));
    expect(sent).toHaveLength(1);
    const initReq = sent[0]!;
    expect(initReq.method).toBe('initialize');
    expect(initReq.params).toEqual({
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: 'anything-agy', version: '0.1.0' },
    });

    // Send non-JSON diagnostic noise, partial JSON chunk, and coalesced CRLF/LF lines
    const initResp = JSON.stringify({ jsonrpc: '2.0', id: initReq.id, result: { protocolVersion: 1 } });
    const upd1 = JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { text: 'Hel' } } },
    });
    const upd2 = JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { text: 'lo' } } },
    });

    child.stdout.write('[diag] booting worker\n{malformed-json\n');
    const splitAt = Math.floor(initResp.length / 2);
    child.stdout.write(initResp.slice(0, splitAt));
    child.stdout.write(`${initResp.slice(splitAt)}\r\n${upd1}\n${upd2}\n`);

    await expect(initPromise).resolves.toEqual({ protocolVersion: 1 });
    expect(updates).toEqual([
      { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { text: 'Hel' } } },
      { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { text: 'lo' } } },
    ]);

    child.emit('exit', 0, null);
  });

  it('sends exact ACP wire payloads for sessionNew, sessionPrompt, sessionSetConfigOption, sessionLoad, sessionClose, and sessionCancel', async () => {
    const child = createFakeChild();
    const spawnFn = vi.fn(() => child as unknown as ChildProcessWithoutNullStreams) as unknown as typeof import('node:child_process').spawn;
    const sent = collectFrames(child.stdin);

    const client = new AcpClient({
      command: 'agy',
      args: ['acp'],
      cwd: 'C:\\repo',
      spawnFn,
    });

    // 1. sessionNew
    const newPromise = client.sessionNew({
      cwd: 'C:\\work',
      additionalDirectories: ['C:\\extra'],
    });
    await new Promise((r) => setTimeout(r, 0));
    const req1 = sent[0]!;
    expect(req1.method).toBe('session/new');
    expect(req1.params).toEqual({
      cwd: 'C:\\work',
      additionalDirectories: ['C:\\extra'],
      mcpServers: [],
    });
    child.stdout.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: req1.id,
        result: {
          sessionId: 'sess-1',
          models: { availableModels: [{ modelId: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' }] },
          modes: [{ id: 'default', name: 'Default' }],
          configOptions: [
            {
              id: 'model',
              name: 'Model',
              currentValue: 'gemini-2.5-pro',
              options: [{ value: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' }],
            },
          ],
        },
      })}\n`,
    );
    const newRes = await newPromise;
    expect(newRes.sessionId).toBe('sess-1');
    expect(newRes.discovery.models).toEqual([{ modelId: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' }]);
    expect(newRes.discovery.modes).toEqual([{ id: 'default', name: 'Default' }]);
    expect(newRes.discovery.configOptions[0]?.id).toBe('model');

    // 2. sessionPrompt (must wrap text in prompt array, never raw text field)
    const promptPromise = client.sessionPrompt({ sessionId: 'sess-1', text: 'hi' });
    await new Promise((r) => setTimeout(r, 0));
    const req2 = sent[1]!;
    expect(req2.method).toBe('session/prompt');
    expect(req2.params).toEqual({
      sessionId: 'sess-1',
      prompt: [{ type: 'text', text: 'hi' }],
    });
    expect(Object.prototype.hasOwnProperty.call(req2.params, 'text')).toBe(false);
    child.stdout.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: req2.id,
        result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5 } },
      })}\n`,
    );
    await expect(promptPromise).resolves.toEqual({
      stopReason: 'end_turn',
      usage: { inputTokens: 10, outputTokens: 5 },
    });

    // 2b. sessionPrompt with image + text, and image-only
    const imgPromptPromise = client.sessionPrompt({
      sessionId: 'sess-1',
      text: 'describe this',
      images: [{ mimeType: 'image/png', data: 'AQID', name: 'shot.png' }],
    });
    await new Promise((r) => setTimeout(r, 0));
    const req2b = sent[2]!;
    expect(req2b.method).toBe('session/prompt');
    expect(req2b.params).toEqual({
      sessionId: 'sess-1',
      prompt: [
        { type: 'text', text: 'describe this' },
        { type: 'image', data: 'AQID', mimeType: 'image/png' },
      ],
    });
    child.stdout.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: req2b.id,
        result: { stopReason: 'end_turn' },
      })}\n`,
    );
    await expect(imgPromptPromise).resolves.toEqual({ stopReason: 'end_turn' });

    const imgOnlyPromise = client.sessionPrompt({
      sessionId: 'sess-1',
      text: '',
      images: [{ mimeType: 'image/jpeg', data: 'BAUG' }],
    });
    await new Promise((r) => setTimeout(r, 0));
    const req2c = sent[3]!;
    expect(req2c.params).toEqual({
      sessionId: 'sess-1',
      prompt: [{ type: 'image', data: 'BAUG', mimeType: 'image/jpeg' }],
    });
    child.stdout.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: req2c.id,
        result: { stopReason: 'end_turn' },
      })}\n`,
    );
    await expect(imgOnlyPromise).resolves.toEqual({ stopReason: 'end_turn' });

    // 3. sessionSetConfigOption
    const cfgPromise = client.sessionSetConfigOption({
      sessionId: 'sess-1',
      configId: 'thought_level',
      value: 'high',
    });
    await new Promise((r) => setTimeout(r, 0));
    const req3 = sent[4]!;
    expect(req3.method).toBe('session/set_config_option');
    expect(req3.params).toEqual({
      sessionId: 'sess-1',
      configId: 'thought_level',
      value: 'high',
    });
    child.stdout.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: req3.id,
        result: { configOptions: [{ id: 'thought_level', name: 'Thought', currentValue: 'high', options: [] }] },
      })}\n`,
    );
    await expect(cfgPromise).resolves.toHaveLength(1);

    // 4. sessionLoad
    const loadPromise = client.sessionLoad({ sessionId: 'sess-1', cwd: 'C:\\work' });
    await new Promise((r) => setTimeout(r, 0));
    const req4 = sent[5]!;
    expect(req4).toMatchObject({
      jsonrpc: '2.0',
      method: 'session/load',
      params: { sessionId: 'sess-1', cwd: 'C:\\work', mcpServers: [] },
    });
    child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: req4.id, result: {} })}\n`);
    await expect(loadPromise).resolves.toBeUndefined();

    // 5. sessionCancel (notification without id)
    client.sessionCancel('sess-1');
    await new Promise((r) => setTimeout(r, 0));
    const req5 = sent[6]!;
    expect(req5).toEqual({
      jsonrpc: '2.0',
      method: 'session/cancel',
      params: { sessionId: 'sess-1' },
    });
    expect('id' in req5).toBe(false);

    // 6. sessionClose
    const closePromise = client.sessionClose('sess-1');
    await new Promise((r) => setTimeout(r, 0));
    const req6 = sent[7]!;
    expect(req6).toMatchObject({
      jsonrpc: '2.0',
      method: 'session/close',
      params: { sessionId: 'sess-1' },
    });
    child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: req6.id, result: {} })}\n`);
    await expect(closePromise).resolves.toBeUndefined();

    child.emit('exit', 0, null);
  });

  it('preserves exact string or numeric rpcRequestId on session/request_permission responses', async () => {
    const child = createFakeChild();
    const spawnFn = vi.fn(() => child as unknown as ChildProcessWithoutNullStreams) as unknown as typeof import('node:child_process').spawn;
    const sent = collectFrames(child.stdin);
    const receivedReqs: AcpServerPermissionRequest[] = [];

    new AcpClient({
      command: 'agy',
      args: ['acp'],
      cwd: 'C:\\repo',
      spawnFn,
      onPermissionRequest: async (req) => {
        receivedReqs.push(req);
        if (req.id === 'jetski-acp-front:2') {
          return { outcome: { outcome: 'selected', optionId: 'allow-once' } };
        }
        throw new Error('handler failure');
      },
    });

    child.stdout.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 'jetski-acp-front:2',
        method: 'session/request_permission',
        params: {
          sessionId: 's1',
          toolCall: { title: 'Run ls' },
          options: [{ optionId: 'allow-once', name: 'Allow', kind: 'allow_once' }],
        },
      })}\n`,
    );

    child.stdout.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 77,
        method: 'session/request_permission',
        params: {
          sessionId: 's1',
          toolCall: { title: 'Run rm' },
          options: [{ optionId: 'allow-once', name: 'Allow', kind: 'allow_once' }],
        },
      })}\n`,
    );

    await new Promise((r) => setTimeout(r, 20));
    expect(receivedReqs[0]?.id).toBe('jetski-acp-front:2');
    expect(receivedReqs[1]?.id).toBe(77);

    expect(sent).toContainEqual({
      jsonrpc: '2.0',
      id: 'jetski-acp-front:2',
      result: { outcome: { outcome: 'selected', optionId: 'allow-once' } },
    });
    expect(sent).toContainEqual({
      jsonrpc: '2.0',
      id: 77,
      result: { outcome: { outcome: 'cancelled' } },
    });

    child.emit('exit', 0, null);
  });

  it('gracefully closes stdin first on shutdown(graceMs) and only invokes forceKillTreeFn after grace timeout', async () => {
    vi.useFakeTimers();

    // Case 1: exits naturally after stdin.end() within graceMs
    const child1 = createFakeChild(1001);
    const forceKill1 = vi.fn(async () => undefined);
    let stdinEnded1 = false;
    child1.stdin.on('finish', () => {
      stdinEnded1 = true;
    });
    const client1 = new AcpClient({
      command: 'agy',
      args: ['acp'],
      cwd: 'C:\\repo',
      spawnFn: (() => child1 as unknown as ChildProcessWithoutNullStreams) as unknown as typeof import('node:child_process').spawn,
      forceKillTreeFn: forceKill1,
    });

    const pShut1 = client1.shutdown(50);
    await vi.advanceTimersByTimeAsync(10);
    expect(stdinEnded1).toBe(true);
    expect(forceKill1).not.toHaveBeenCalled();
    expect(child1.kill).not.toHaveBeenCalled();
    child1.emit('exit', 0, null);
    await pShut1;
    expect(forceKill1).not.toHaveBeenCalled();
    expect(client1.isAlive).toBe(false);

    // Case 2: ignores stdin.end() past 50ms -> forceKillTreeFn invoked only after 50ms
    const child2 = createFakeChild(2002);
    const forceKill2 = vi.fn(async (_pid: number) => {
      child2.emit('exit', 1, null);
    });
    const client2 = new AcpClient({
      command: 'agy',
      args: ['acp'],
      cwd: 'C:\\repo',
      spawnFn: (() => child2 as unknown as ChildProcessWithoutNullStreams) as unknown as typeof import('node:child_process').spawn,
      forceKillTreeFn: forceKill2,
    });

    const pShut2 = client2.shutdown(50);
    await vi.advanceTimersByTimeAsync(40);
    expect(forceKill2).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(15);
    await pShut2;
    expect(forceKill2).toHaveBeenCalledWith(2002);
    expect(client2.isAlive).toBe(false);
  });

  it('rejects all pending RPC requests with RUNTIME_ERROR and triggers onExit with stderrTail on unexpected exit', async () => {
    const child = createFakeChild();
    const exitEvents: Array<{ code: number | null; signal: NodeJS.Signals | null; stderrTail: string }> = [];

    const client = new AcpClient({
      command: 'agy',
      args: ['acp'],
      cwd: 'C:\\repo',
      spawnFn: (() => child as unknown as ChildProcessWithoutNullStreams) as unknown as typeof import('node:child_process').spawn,
      onExit: (info) => exitEvents.push(info),
    });

    const promptPromise = client.sessionPrompt({ sessionId: 's1', text: 'hello' });
    child.stderr.write('line 1\nfatal boom\n');
    await new Promise((r) => setTimeout(r, 0));

    child.emit('exit', 137, 'SIGKILL');

    await expect(promptPromise).rejects.toBeInstanceOf(AppError);
    await expect(promptPromise).rejects.toMatchObject({ code: 'RUNTIME_ERROR' });
    expect(client.isAlive).toBe(false);
    expect(exitEvents).toEqual([
      {
        code: 137,
        signal: 'SIGKILL',
        stderrTail: expect.stringContaining('fatal boom'),
      },
    ]);
  });

  it('rejects RPC responses containing error with AppError(RUNTIME_ERROR) and caps stderrTail at 50 lines / 4KB', async () => {
    const child = createFakeChild();
    const sent = collectFrames(child.stdin);
    let capturedTail = '';

    const client = new AcpClient({
      command: 'agy',
      args: ['acp'],
      cwd: 'C:\\repo',
      spawnFn: (() => child as unknown as ChildProcessWithoutNullStreams) as unknown as typeof import('node:child_process').spawn,
      onExit: (info) => {
        capturedTail = info.stderrTail;
      },
    });

    const loadPromise = client.sessionLoad({ sessionId: 'missing', cwd: 'C:\\repo' });
    await new Promise((r) => setTimeout(r, 0));
    child.stdout.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: sent[0]!.id,
        error: { code: -32002, message: 'Session not found' },
      })}\n`,
    );
    await expect(loadPromise).rejects.toMatchObject({
      code: 'RUNTIME_ERROR',
      message: 'Session not found',
    });

    for (let i = 1; i <= 80; i += 1) {
      child.stderr.write(`stderr-line-${i}\n`);
    }
    await new Promise((r) => setTimeout(r, 0));
    child.emit('exit', 1, null);

    const lines = capturedTail.split('\n').filter(Boolean);
    expect(lines.length).toBeLessThanOrEqual(50);
    expect(capturedTail).toContain('stderr-line-80');
    expect(capturedTail).not.toContain('stderr-line-1\n');
    expect(capturedTail.length).toBeLessThanOrEqual(4096);
  });
});
