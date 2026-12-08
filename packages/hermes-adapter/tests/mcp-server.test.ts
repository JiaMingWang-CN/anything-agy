import fs from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WorkbenchEngine } from '@anything-agy/core';
import { createServerApp } from '@anything-agy/server';
import { HermesBridge, startMcpStdioServer } from '../src/index.js';

const RM_OPTIONS = { recursive: true, force: true, maxRetries: 5, retryDelay: 150 } as const;

interface JsonRpcLine {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

class StdioMcpTestClient {
  private readonly input = new PassThrough();
  private readonly output = new PassThrough();
  private readonly pending = new Map<string | number, (msg: JsonRpcLine) => void>();
  private readonly server: { close: () => void };
  private buf = '';
  private nextId = 1;

  constructor(bridge: HermesBridge) {
    this.server = startMcpStdioServer({
      bridge,
      input: this.input,
      output: this.output,
    });

    this.output.on('data', (chunk: Buffer | string) => {
      this.buf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      const lines = this.buf.split('\n');
      this.buf = lines.pop() ?? '';
      for (const raw of lines) {
        const line = raw.replace(/\r$/, '').trim();
        if (!line) continue;
        const parsed = JSON.parse(line) as JsonRpcLine;
        if (parsed.id !== null && this.pending.has(parsed.id)) {
          const resolve = this.pending.get(parsed.id)!;
          this.pending.delete(parsed.id);
          resolve(parsed);
        }
      }
    });
  }

  notify(method: string, params?: Record<string, unknown>): void {
    this.input.write(`${JSON.stringify({ jsonrpc: '2.0', method, ...(params ? { params } : {}) })}\n`);
  }

  request(method: string, params?: Record<string, unknown>): Promise<JsonRpcLine> {
    const id = this.nextId++;
    return new Promise((resolve) => {
      this.pending.set(id, resolve);
      this.input.write(
        `${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) })}\n`,
      );
    });
  }

  close(): void {
    this.server.close();
    this.input.end();
  }
}

describe('anything-agy stdio MCP server', () => {
  const AUTH_TOKEN = 'mcp-test-token-456';
  let tmpHome: string;
  let engine: WorkbenchEngine;
  let app: Awaited<ReturnType<typeof createServerApp>>;
  let baseUrl: string;
  let mcpClient: StdioMcpTestClient;

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'anything-agy-mcp-'));

    // Seed a mock host plugin (with plugin_data that must NOT be copied)
    const hostPluginDir = path.join(tmpHome, '.gemini', 'config', 'plugins', 'demo-tool');
    await fs.mkdir(path.join(hostPluginDir, 'plugin_data'), { recursive: true });
    await fs.writeFile(
      path.join(hostPluginDir, 'plugin.json'),
      JSON.stringify({ name: 'demo-tool', version: '1.0.0', description: 'Demo plugin' }),
      'utf8',
    );
    await fs.writeFile(
      path.join(hostPluginDir, 'plugin_data', 'secret-memory.txt'),
      'host-private-memory',
      'utf8',
    );

    engine = new WorkbenchEngine({ homeDir: tmpHome });
    app = await createServerApp({
      engine,
      config: {
        host: '127.0.0.1',
        port: 0,
        envToken: AUTH_TOKEN,
        idleTimeoutMs: 60_000,
      },
      getAgyVersion: async () => '1.5.25',
    });

    await app.listen({ host: '127.0.0.1', port: 0 });
    const addr = app.server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;

    const bridge = new HermesBridge({ baseUrl, token: AUTH_TOKEN });
    mcpClient = new StdioMcpTestClient(bridge);
  });

  afterEach(async () => {
    mcpClient.close();
    await app.close();
    await engine.shutdown();
    await fs.rm(tmpHome, RM_OPTIONS);
  });

  it('handles initialize, ping, tools/list, and unknown methods per MCP JSON-RPC 2.0', async () => {
    const initRes = await mcpClient.request('initialize', {
      protocolVersion: '2025-03-26',
      clientInfo: { name: 'hermes-agent', version: '1.0.0' },
    });
    expect(initRes.error).toBeUndefined();
    expect(initRes.result?.protocolVersion).toBe('2025-03-26');
    expect((initRes.result?.serverInfo as { name: string }).name).toBe('anything-agy-mcp');

    // Notification must not block or emit errors
    mcpClient.notify('notifications/initialized');

    const pingRes = await mcpClient.request('ping');
    expect(pingRes.result).toEqual({});

    const listRes = await mcpClient.request('tools/list');
    const tools = listRes.result?.tools as Array<{ name: string; inputSchema: unknown }>;
    expect(tools.length).toBe(12);
    expect(tools.some((t) => t.name === 'agy_create_profile')).toBe(true);
    expect(tools.some((t) => t.name === 'agy_run_task')).toBe(true);
    // Destructive delete or secret read must NOT be exposed
    expect(tools.some((t) => t.name.includes('delete_profile'))).toBe(false);
    expect(tools.some((t) => t.name.includes('secret'))).toBe(false);

    const unknownRes = await mcpClient.request('resources/list');
    expect(unknownRes.error?.code).toBe(-32601);
  });

  it('creates, configures, clones isolated profiles and clones host plugins cleanly via tools/call', async () => {
    const callTool = async (name: string, args: Record<string, unknown> = {}) => {
      const res = await mcpClient.request('tools/call', { name, arguments: args });
      const content = res.result?.content as Array<{ type: string; text: string }>;
      return {
        isError: Boolean(res.result?.isError),
        payload: JSON.parse(content[0]!.text) as Record<string, unknown>,
      };
    };

    // 1. Create isolated profile
    const created = await callTool('agy_create_profile', {
      id: 'audit-bot',
      name: 'Audit Bot',
      description: 'Read-only security reviewer',
      defaultApprovalPolicy: 'auto_deny',
    });
    expect(created.isError).toBe(false);
    expect((created.payload.profile as { id: string }).id).toBe('audit-bot');

    // 2. Write isolated AGENTS.md
    const rulesRes = await callTool('agy_put_profile_rules', {
      profileId: 'audit-bot',
      content: '# Audit Bot Rules\nNever modify files.\n',
    });
    expect(rulesRes.isError).toBe(false);
    const savedRules = await engine.profiles.getRules('audit-bot');
    expect(savedRules).toContain('Never modify files.');

    // 3. Update allowlisted CLI settings
    const settingsRes = await callTool('agy_update_profile_settings', {
      profileId: 'audit-bot',
      agentMode: 'plan',
      toolPermission: 'strict',
    });
    expect(settingsRes.isError).toBe(false);
    expect((settingsRes.payload.settings as { agentMode: string }).agentMode).toBe('plan');
    expect((settingsRes.payload.settings as { toolPermission: string }).toolPermission).toBe(
      'strict',
    );

    // 4. Discover and clone clean host plugin (excluding plugin_data)
    const hostPlugins = await callTool('agy_list_host_plugins', { profileId: 'audit-bot' });
    expect(hostPlugins.isError).toBe(false);
    expect(
      (hostPlugins.payload.hostPlugins as Array<{ name: string }>).some(
        (p) => p.name === 'demo-tool',
      ),
    ).toBe(true);

    const clonedPlugin = await callTool('agy_clone_host_plugin', {
      profileId: 'audit-bot',
      pluginName: 'demo-tool',
    });
    expect(clonedPlugin.isError).toBe(false);
    const copiedSecretPath = path.join(
      tmpHome,
      '.anything-agy',
      'profiles',
      'audit-bot',
      'config',
      'plugins',
      'demo-tool',
      'plugin_data',
      'secret-memory.txt',
    );
    await expect(fs.access(copiedSecretPath)).rejects.toThrow();

    // 5. Clone profile cleanly into another isolated profile
    const clonedProfile = await callTool('agy_clone_profile', {
      sourceProfileId: 'audit-bot',
      newId: 'audit-bot-v2',
      name: 'Audit Bot V2',
    });
    expect(clonedProfile.isError).toBe(false);
    expect((clonedProfile.payload.profile as { id: string }).id).toBe('audit-bot-v2');

    // 6. Validation errors surface cleanly as MCP tool isError: true
    const invalidRes = await callTool('agy_create_profile', {
      id: '../escape',
      name: 'Invalid',
    });
    expect(invalidRes.isError).toBe(true);
    expect((invalidRes.payload.error as { code: string }).code).toBe('VALIDATION_ERROR');
  });
});
