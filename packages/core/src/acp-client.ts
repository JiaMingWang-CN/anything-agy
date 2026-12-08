import { spawn, type ChildProcess } from 'node:child_process';
import {
  AppError,
  type ApprovalOption,
  type ModelDiscoveryResult,
  type PromptImage,
} from '@anything-agy/protocol';
import type { PermissionDecision } from './approval-broker.js';

export interface AcpServerPermissionRequest {
  id: string | number;
  sessionId: string;
  toolCall: Record<string, unknown>;
  options: ApprovalOption[];
}

export interface AcpSessionUpdate {
  sessionId: string;
  update: Record<string, unknown>;
}

export interface AcpPromptResult {
  stopReason: string;
  usage?: Record<string, number>;
}

export type AcpPromptContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string };

export interface AcpClientOptions {
  command: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  spawnFn?: typeof import('node:child_process').spawn;
  forceKillTreeFn?: (pid: number) => Promise<void>;
  onSessionUpdate?: (ev: AcpSessionUpdate) => void;
  onPermissionRequest?: (req: AcpServerPermissionRequest) => Promise<PermissionDecision>;
  onExit?: (info: {
    code: number | null;
    signal: NodeJS.Signals | null;
    stderrTail: string;
  }) => void;
}

interface PendingRpc {
  method: string;
  resolve: (value: unknown) => void;
  reject: (err: unknown) => void;
}

const MAX_STDERR_BYTES = 4096;
const MAX_STDERR_LINES = 50;

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function normalizeApprovalOptions(raw: unknown): ApprovalOption[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const options: ApprovalOption[] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) continue;
    const optionId = typeof item.optionId === 'string' ? item.optionId : '';
    const name = typeof item.name === 'string' ? item.name : optionId;
    const kind = typeof item.kind === 'string' ? item.kind : 'allow_once';
    if (optionId) {
      options.push({ optionId, name, kind });
    }
  }
  return options;
}

function normalizeConfigOptions(raw: unknown): ModelDiscoveryResult['configOptions'] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const result: ModelDiscoveryResult['configOptions'] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) continue;
    const id = typeof item.id === 'string' ? item.id : '';
    if (!id) continue;
    const name = typeof item.name === 'string' ? item.name : id;
    const category = typeof item.category === 'string' ? item.category : undefined;
    const currentValue = typeof item.currentValue === 'string' ? item.currentValue : undefined;

    const rawOpts = Array.isArray(item.options) ? item.options : [];
    const options: Array<{ value: string; name: string; description?: string }> = [];
    for (const opt of rawOpts) {
      if (!isPlainObject(opt)) continue;
      const value =
        typeof opt.value === 'string'
          ? opt.value
          : typeof opt.id === 'string'
            ? opt.id
            : '';
      if (!value) continue;
      const optName = typeof opt.name === 'string' ? opt.name : value;
      const description = typeof opt.description === 'string' ? opt.description : undefined;
      options.push({
        value,
        name: optName,
        ...(description !== undefined ? { description } : {}),
      });
    }

    result.push({
      id,
      name,
      ...(category !== undefined ? { category } : {}),
      ...(currentValue !== undefined ? { currentValue } : {}),
      options,
    });
  }
  return result;
}

function normalizeDiscoveryResult(raw: Record<string, unknown>): ModelDiscoveryResult {
  let rawModels: unknown[] = [];
  if (Array.isArray(raw.models)) {
    rawModels = raw.models;
  } else if (isPlainObject(raw.models) && Array.isArray(raw.models.availableModels)) {
    rawModels = raw.models.availableModels;
  }

  const models: ModelDiscoveryResult['models'] = [];
  for (const item of rawModels) {
    if (!isPlainObject(item)) continue;
    const modelId =
      typeof item.modelId === 'string'
        ? item.modelId
        : typeof item.id === 'string'
          ? item.id
          : '';
    if (!modelId) continue;
    const name = typeof item.name === 'string' ? item.name : modelId;
    models.push({ modelId, name });
  }

  let rawModes: unknown[] = [];
  if (Array.isArray(raw.modes)) {
    rawModes = raw.modes;
  } else if (isPlainObject(raw.modes) && Array.isArray(raw.modes.availableModes)) {
    rawModes = raw.modes.availableModes;
  }

  const modes: ModelDiscoveryResult['modes'] = [];
  for (const item of rawModes) {
    if (!isPlainObject(item)) continue;
    const id = typeof item.id === 'string' ? item.id : '';
    if (!id) continue;
    const name = typeof item.name === 'string' ? item.name : id;
    const description = typeof item.description === 'string' ? item.description : undefined;
    modes.push({
      id,
      name,
      ...(description !== undefined ? { description } : {}),
    });
  }

  const configOptions = normalizeConfigOptions(raw.configOptions);

  return {
    models,
    modes,
    configOptions,
  };
}

function extractNumericUsage(raw: unknown): Record<string, number> | undefined {
  if (!isPlainObject(raw)) {
    return undefined;
  }
  const usage: Record<string, number> = {};
  let hasAny = false;
  for (const [key, val] of Object.entries(raw)) {
    if (typeof val === 'number' && Number.isFinite(val)) {
      usage[key] = val;
      hasAny = true;
    }
  }
  return hasAny ? usage : undefined;
}

function runWindowsTaskkill(pid: number): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(fallbackTimer);
      resolve();
    };

    const fallbackTimer = setTimeout(finish, 2000);
    fallbackTimer.unref?.();

    try {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.once('exit', finish);
      killer.once('error', finish);
    } catch {
      finish();
    }
  });
}

/**
 * Low-level NDJSON JSON-RPC 2.0 client managing a single `agy acp` child process.
 */
export class AcpClient {
  private readonly opts: AcpClientOptions;
  private readonly child: ChildProcess;
  private readonly pendingRequests = new Map<number, PendingRpc>();
  private nextId = 0;
  private stdoutBuffer = '';
  private stderrBuffer = '';
  private _isAlive = true;
  private exited = false;
  private shuttingDown = false;
  private shutdownPromise?: Promise<void>;
  private readonly exitPromise: Promise<void>;
  private resolveExitPromise!: () => void;

  constructor(opts: AcpClientOptions) {
    this.opts = opts;
    this.exitPromise = new Promise<void>((resolve) => {
      this.resolveExitPromise = resolve;
    });

    const spawnImpl = opts.spawnFn ?? spawn;
    this.child = spawnImpl(opts.command, opts.args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    this.child.stdout?.on('data', (chunk: Buffer | string) => {
      this.onStdoutData(chunk);
    });
    this.child.stdout?.on('end', () => {
      this.flushStdoutRemainder();
    });

    this.child.stderr?.on('data', (chunk: Buffer | string) => {
      this.appendStderr(chunk);
    });

    this.child.stdin?.on('error', () => {
      // Ignore EPIPE when child exits concurrently with a write
    });

    this.child.once('exit', (code, signal) => {
      this.handleExit(code, signal);
    });
    this.child.once('error', (err) => {
      this.appendStderr(`\n[spawn error] ${err.message}`);
      this.handleExit(null, null);
    });
  }

  get isAlive(): boolean {
    return this._isAlive;
  }

  async initialize(): Promise<Record<string, unknown>> {
    const res = await this.request<unknown>('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: 'anything-agy', version: '0.1.0' },
    });
    return isPlainObject(res) ? res : {};
  }

  async sessionNew(params: {
    cwd: string;
    additionalDirectories?: string[];
    mcpServers?: unknown[];
  }): Promise<{ sessionId: string; discovery: ModelDiscoveryResult }> {
    const rpcParams: Record<string, unknown> = {
      cwd: params.cwd,
      mcpServers: params.mcpServers ?? [],
    };
    if (params.additionalDirectories && params.additionalDirectories.length > 0) {
      rpcParams.additionalDirectories = params.additionalDirectories;
    }

    const res = await this.request<unknown>('session/new', rpcParams);
    const obj = isPlainObject(res) ? res : {};
    const sessionId = typeof obj.sessionId === 'string' ? obj.sessionId : '';
    if (!sessionId) {
      throw new AppError('RUNTIME_ERROR', 'ACP session/new returned empty sessionId');
    }

    return {
      sessionId,
      discovery: normalizeDiscoveryResult(obj),
    };
  }

  async sessionLoad(params: {
    sessionId: string;
    cwd: string;
    mcpServers?: unknown[];
  }): Promise<void> {
    await this.request<unknown>('session/load', {
      sessionId: params.sessionId,
      cwd: params.cwd,
      mcpServers: params.mcpServers ?? [],
    });
  }

  async sessionClose(sessionId: string): Promise<void> {
    await this.request<unknown>('session/close', { sessionId });
  }

  async sessionSetConfigOption(params: {
    sessionId: string;
    configId: 'model' | 'thought_level' | 'mode';
    value: string;
  }): Promise<ModelDiscoveryResult['configOptions']> {
    const res = await this.request<unknown>('session/set_config_option', {
      sessionId: params.sessionId,
      configId: params.configId,
      value: params.value,
    });
    const obj = isPlainObject(res) ? res : {};
    return normalizeConfigOptions(obj.configOptions);
  }

  async sessionPrompt(params: {
    sessionId: string;
    text: string;
    images?: PromptImage[];
  }): Promise<AcpPromptResult> {
    const prompt: AcpPromptContentBlock[] = [];
    if (params.text.length > 0 || !params.images?.length) {
      prompt.push({ type: 'text', text: params.text });
    }
    for (const img of params.images ?? []) {
      prompt.push({ type: 'image', data: img.data, mimeType: img.mimeType });
    }

    const res = await this.request<unknown>('session/prompt', {
      sessionId: params.sessionId,
      prompt,
    });
    const obj = isPlainObject(res) ? res : {};
    const stopReason = typeof obj.stopReason === 'string' ? obj.stopReason : 'end_turn';
    const usage = extractNumericUsage(obj.usage);
    return {
      stopReason,
      ...(usage !== undefined ? { usage } : {}),
    };
  }

  sessionCancel(sessionId: string): void {
    this.writeFrame({
      jsonrpc: '2.0',
      method: 'session/cancel',
      params: { sessionId },
    });
  }

  async shutdown(graceMs = 5000): Promise<void> {
    if (this.exited) {
      return;
    }
    if (this.shutdownPromise) {
      return this.shutdownPromise;
    }

    this.shutdownPromise = this.performShutdown(graceMs);
    return this.shutdownPromise;
  }

  private async performShutdown(graceMs: number): Promise<void> {
    this.shuttingDown = true;

    // Phase 1: only close stdin and wait for natural exit
    try {
      if (this.child.stdin && !this.child.stdin.destroyed && !this.child.stdin.writableEnded) {
        this.child.stdin.end();
      }
    } catch {
      // Ignore stream close errors
    }

    const exitedGracefully = await this.waitForExit(graceMs);
    if (exitedGracefully || this.exited) {
      return;
    }

    // Phase 2: force kill process tree after grace timeout
    if (this.opts.forceKillTreeFn && this.child.pid !== undefined) {
      await this.opts.forceKillTreeFn(this.child.pid).catch(() => undefined);
    } else if (process.platform === 'win32' && this.child.pid !== undefined) {
      await runWindowsTaskkill(this.child.pid);
    } else {
      try {
        this.child.kill('SIGTERM');
      } catch {
        // Ignore if already dead
      }
      const exitedAfterTerm = await this.waitForExit(500);
      if (!exitedAfterTerm && !this.exited) {
        try {
          this.child.kill('SIGKILL');
        } catch {
          // Ignore if already dead
        }
      }
    }

    const exitedAfterForce = await this.waitForExit(2000);
    if (!exitedAfterForce && !this.exited) {
      this.handleExit(null, null);
    }
  }

  private waitForExit(timeoutMs: number): Promise<boolean> {
    if (this.exited) {
      return Promise.resolve(true);
    }
    if (timeoutMs <= 0) {
      return Promise.resolve(false);
    }
    return new Promise<boolean>((resolve) => {
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        resolve(this.exited);
      }, timeoutMs);
      timer.unref?.();

      void this.exitPromise.then(() => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  private request<T>(method: string, params?: Record<string, unknown>): Promise<T> {
    if (!this._isAlive || this.exited || this.shuttingDown) {
      return Promise.reject(
        new AppError('RUNTIME_ERROR', `ACP process is not alive for method "${method}"`),
      );
    }
    const stdin = this.child.stdin;
    if (!stdin || stdin.destroyed || stdin.writableEnded) {
      return Promise.reject(
        new AppError('RUNTIME_ERROR', `ACP stdin is closed for method "${method}"`),
      );
    }

    const id = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      this.pendingRequests.set(id, {
        method,
        resolve: resolve as (value: unknown) => void,
        reject,
      });

      const ok = this.writeFrame({
        jsonrpc: '2.0',
        id,
        method,
        ...(params !== undefined ? { params } : {}),
      });

      if (!ok) {
        this.pendingRequests.delete(id);
        reject(new AppError('RUNTIME_ERROR', `Failed to write ACP request "${method}"`));
      }
    });
  }

  private writeFrame(payload: Record<string, unknown>): boolean {
    if (!this._isAlive || this.exited) {
      return false;
    }
    const stdin = this.child.stdin;
    if (!stdin || stdin.destroyed || stdin.writableEnded) {
      return false;
    }
    try {
      stdin.write(`${JSON.stringify(payload)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  private onStdoutData(chunk: Buffer | string): void {
    this.stdoutBuffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    const lines = this.stdoutBuffer.split('\n');
    this.stdoutBuffer = lines.pop() ?? '';
    for (const rawLine of lines) {
      this.processLine(rawLine);
    }
  }

  private flushStdoutRemainder(): void {
    if (!this.stdoutBuffer) {
      return;
    }
    const remainder = this.stdoutBuffer;
    this.stdoutBuffer = '';
    this.processLine(remainder);
  }

  private processLine(rawLine: string): void {
    const line = rawLine.replace(/\r$/, '').trim();
    if (!line || !line.startsWith('{')) {
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }

    if (!isPlainObject(parsed)) {
      return;
    }

    this.handleJsonRpcMessage(parsed);
  }

  private handleJsonRpcMessage(msg: Record<string, unknown>): void {
    const method = typeof msg.method === 'string' ? msg.method : undefined;
    const hasId = msg.id !== undefined && msg.id !== null;

    // 1. JSON-RPC response to our outgoing request
    if (hasId && !method) {
      const numericId = typeof msg.id === 'number' ? msg.id : undefined;
      if (numericId === undefined) {
        return;
      }
      const pending = this.pendingRequests.get(numericId);
      if (!pending) {
        return;
      }
      this.pendingRequests.delete(numericId);

      if (msg.error !== undefined && msg.error !== null) {
        const errObj = isPlainObject(msg.error) ? msg.error : undefined;
        const errMsg =
          errObj && typeof errObj.message === 'string'
            ? errObj.message
            : `ACP request "${pending.method}" failed`;
        pending.reject(new AppError('RUNTIME_ERROR', errMsg, msg.error));
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // 2. Server -> Client notification: session/update
    if (method === 'session/update') {
      const params = isPlainObject(msg.params) ? msg.params : {};
      const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
      const update = isPlainObject(params.update) ? params.update : {};
      try {
        this.opts.onSessionUpdate?.({ sessionId, update });
      } catch {
        // Isolate listener errors from stream parsing
      }
      return;
    }

    // 3. Server -> Client request: session/request_permission (preserve exact string|number id)
    if (method === 'session/request_permission' && hasId) {
      const rawId = msg.id;
      const id: string | number =
        typeof rawId === 'string' || typeof rawId === 'number' ? rawId : String(rawId);
      const params = isPlainObject(msg.params) ? msg.params : {};
      const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
      const toolCall = isPlainObject(params.toolCall) ? params.toolCall : {};
      const options = normalizeApprovalOptions(params.options);

      void this.handlePermissionRequest({ id, sessionId, toolCall, options });
    }
  }

  private async handlePermissionRequest(req: AcpServerPermissionRequest): Promise<void> {
    let decision: PermissionDecision = { outcome: { outcome: 'cancelled' } };
    if (this.opts.onPermissionRequest) {
      try {
        decision = await this.opts.onPermissionRequest(req);
      } catch {
        decision = { outcome: { outcome: 'cancelled' } };
      }
    }
    this.writeFrame({
      jsonrpc: '2.0',
      id: req.id,
      result: decision,
    });
  }

  private appendStderr(chunk: Buffer | string): void {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    this.stderrBuffer += text;
    if (this.stderrBuffer.length > MAX_STDERR_BYTES * 2) {
      this.stderrBuffer = this.stderrBuffer.slice(-MAX_STDERR_BYTES);
    }
  }

  private getStderrTail(): string {
    const lines = this.stderrBuffer.split(/\r?\n/);
    const tail = lines.slice(-MAX_STDERR_LINES).join('\n');
    return tail.length > MAX_STDERR_BYTES ? tail.slice(-MAX_STDERR_BYTES) : tail;
  }

  private handleExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.exited) {
      return;
    }
    this.exited = true;
    this._isAlive = false;

    const stderrTail = this.getStderrTail();
    const exitErr = new AppError(
      'RUNTIME_ERROR',
      `ACP process exited unexpectedly (code=${String(code)}, signal=${String(signal)})`,
      { code, signal, stderrTail },
    );

    const pending = [...this.pendingRequests.values()];
    this.pendingRequests.clear();
    for (const entry of pending) {
      entry.reject(exitErr);
    }

    this.resolveExitPromise();

    try {
      this.opts.onExit?.({ code, signal, stderrTail });
    } catch {
      // Never throw out of exit event handler
    }
  }
}
