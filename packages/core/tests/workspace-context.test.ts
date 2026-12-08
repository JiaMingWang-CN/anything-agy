import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NormalizedSessionEvent, PluginSummary } from '@anything-agy/protocol';
import {
  WorkbenchEngine,
  discoverSessionCommands,
  searchWorkspaceEntries,
} from '../src/index.js';

const RM_OPTIONS = { recursive: true, force: true, maxRetries: 5, retryDelay: 150 } as const;

function createSimpleAcpSpawn(capturedPrompts: Array<unknown[]>) {
  let nextPid = 81000;
  let nextSid = 0;

  return vi.fn(() => {
    const child = new EventEmitter() as EventEmitter & {
      stdin: PassThrough;
      stdout: PassThrough;
      stderr: PassThrough;
      pid: number;
      kill: ReturnType<typeof vi.fn>;
    };
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.pid = ++nextPid;
    child.kill = vi.fn(() => true);

    let buf = '';
    child.stdin.on('data', (chunk: Buffer | string) => {
      buf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      const parts = buf.split('\n');
      buf = parts.pop() ?? '';
      for (const raw of parts) {
        const line = raw.replace(/\r$/, '').trim();
        if (!line) continue;
        const msg = JSON.parse(line) as Record<string, unknown>;
        const method = typeof msg.method === 'string' ? msg.method : '';
        if (msg.id === undefined) continue;

        if (method === 'initialize') {
          child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })}\n`);
        } else if (method === 'session/new') {
          child.stdout.write(
            `${JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: { sessionId: `ctx-sess-${++nextSid}`, models: [], modes: [], configOptions: [] },
            })}\n`,
          );
        } else if (method === 'session/prompt') {
          const params = msg.params as { sessionId: string; prompt?: unknown[] };
          capturedPrompts.push(params.prompt ?? []);
          child.stdout.write(
            `${JSON.stringify({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: params.sessionId,
                update: {
                  sessionUpdate: 'available_commands_update',
                  availableCommands: [{ name: 'plan', description: 'ACP runtime plan' }],
                },
              },
            })}\n`,
          );
          child.stdout.write(
            `${JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: { stopReason: 'end_turn' },
            })}\n`,
          );
        } else {
          child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`);
        }
      }
    });

    return child as unknown as ChildProcessWithoutNullStreams;
  });
}

describe('workspace-context & multimodal prompt integration', () => {
  let tmpHome = '';
  let workspaceDir = '';
  let extraDir = '';
  let engine: WorkbenchEngine | null = null;

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-ctx-home-'));
    workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-ctx-ws-'));
    extraDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-ctx-extra-'));
  });

  afterEach(async () => {
    if (engine) {
      await engine.shutdown();
      engine = null;
    }
    await fs.rm(tmpHome, RM_OPTIONS);
    await fs.rm(workspaceDir, RM_OPTIONS);
    await fs.rm(extraDir, RM_OPTIONS);
  });

  it('searches workspace files/directories while ignoring node_modules and .git', async () => {
    await fs.mkdir(path.join(workspaceDir, 'src', 'components'), { recursive: true });
    await fs.mkdir(path.join(workspaceDir, 'node_modules', 'pkg'), { recursive: true });
    await fs.mkdir(path.join(workspaceDir, '.git', 'objects'), { recursive: true });
    await fs.writeFile(path.join(workspaceDir, 'src', 'index.ts'), 'export {};\n');
    await fs.writeFile(path.join(workspaceDir, 'src', 'components', 'Sidebar.tsx'), 'export {};\n');
    await fs.writeFile(path.join(workspaceDir, 'node_modules', 'pkg', 'index.js'), '');
    await fs.writeFile(path.join(extraDir, 'shared-utils.ts'), 'export {};\n');

    const files = await searchWorkspaceEntries({
      workspacePath: workspaceDir,
      additionalDirs: [extraDir],
      query: 'index',
      kind: 'file',
    });

    expect(files.map((e) => e.relativePath)).toContain('src/index.ts');
    expect(files.some((e) => e.relativePath.includes('node_modules'))).toBe(false);
    expect(files.some((e) => e.relativePath.includes('.git'))).toBe(false);

    const extraResults = await searchWorkspaceEntries({
      workspacePath: workspaceDir,
      additionalDirs: [extraDir],
      query: 'shared-utils',
      kind: 'file',
    });
    expect(extraResults[0]).toMatchObject({
      name: 'shared-utils.ts',
      kind: 'file',
      rootLabel: path.basename(extraDir),
    });

    const dirs = await searchWorkspaceEntries({
      workspacePath: workspaceDir,
      kind: 'directory',
      query: 'comp',
    });
    expect(dirs.map((d) => d.relativePath)).toEqual(['src/components']);
  });

  it('discovers and deduplicates skills across workspace, profile, enabled plugins, ACP events, and host builtins without writing to host', async () => {
    const profileDir = path.join(tmpHome, '.anything-agy', 'profiles', 'dev');
    const pluginDir = path.join(profileDir, 'config', 'plugins', 'demo-plugin');
    const fakeHostGemini = path.join(tmpHome, 'fake-host-gemini');

    await fs.mkdir(path.join(workspaceDir, '.agents', 'skills', 'ask-spec'), { recursive: true });
    await fs.writeFile(
      path.join(workspaceDir, '.agents', 'skills', 'ask-spec', 'SKILL.md'),
      '---\nname: ask-spec\ndescription: Workspace override description\n---\nBody\n',
    );

    await fs.mkdir(path.join(profileDir, 'skills', 'profile-only'), { recursive: true });
    await fs.writeFile(
      path.join(profileDir, 'skills', 'profile-only', 'SKILL.md'),
      '---\nname: profile-only\ndescription: |\n  Multi-line profile skill\n---\n',
    );

    await fs.mkdir(path.join(pluginDir, 'skills', 'plugin-skill'), { recursive: true });
    await fs.writeFile(
      path.join(pluginDir, 'skills', 'plugin-skill', 'SKILL.md'),
      '---\nname: plugin-skill\ndescription: From enabled plugin\n---\n',
    );

    await fs.mkdir(path.join(fakeHostGemini, 'antigravity', 'builtin', 'skills', 'ask-spec'), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(fakeHostGemini, 'antigravity', 'builtin', 'skills', 'ask-spec', 'SKILL.md'),
      '---\nname: ask-spec\ndescription: Builtin description\n---\n',
    );
    await fs.mkdir(path.join(fakeHostGemini, 'skills', 'builtin-only'), { recursive: true });
    await fs.writeFile(
      path.join(fakeHostGemini, 'skills', 'builtin-only', 'SKILL.md'),
      '---\nname: builtin-only\ndescription: Host builtin skill\n---\n',
    );

    const enabledPlugins: PluginSummary[] = [
      {
        name: 'demo-plugin',
        displayName: 'Demo Plugin',
        enabled: true,
        path: pluginDir,
        hasData: false,
      },
    ];
    const acpEvents: NormalizedSessionEvent[] = [
      {
        seq: 1,
        sessionId: 's1',
        eventType: 'available_commands_update',
        payload: {
          availableCommands: [
            { name: 'compact', description: 'Compact context', input: { hint: '[topic]' } },
          ],
        },
        createdAt: '2026-12-07T00:00:00.000Z',
      },
    ];

    const commands = await discoverSessionCommands({
      workspacePath: workspaceDir,
      profileDir,
      enabledPlugins,
      includeDefaultCustomizations: true,
      hostGeminiDir: fakeHostGemini,
      acpEvents,
    });

    expect(commands.find((c) => c.name === 'ask-spec')).toMatchObject({
      source: 'workspace',
      description: 'Workspace override description',
    });
    expect(commands.find((c) => c.name === 'profile-only')).toMatchObject({
      source: 'profile',
      description: 'Multi-line profile skill',
    });
    expect(commands.find((c) => c.name === 'plugin-skill')).toMatchObject({
      source: 'plugin',
      sourceLabel: 'Demo Plugin',
    });
    expect(commands.find((c) => c.name === 'compact')).toMatchObject({
      source: 'acp',
      inputHint: '[topic]',
    });
    expect(commands.find((c) => c.name === 'builtin-only')).toMatchObject({
      source: 'builtin',
    });

    const withoutBuiltins = await discoverSessionCommands({
      workspacePath: workspaceDir,
      profileDir,
      enabledPlugins,
      includeDefaultCustomizations: false,
      hostGeminiDir: fakeHostGemini,
      acpEvents,
    });
    expect(withoutBuiltins.some((c) => c.name === 'builtin-only')).toBe(false);
  });

  it('persists image attachments in user_message, auto-names session on first prompt, and lists session commands', async () => {
    const capturedPrompts: Array<unknown[]> = [];
    const spawnFn = createSimpleAcpSpawn(capturedPrompts);

    await fs.mkdir(path.join(workspaceDir, '.agents', 'skills', 'review'), { recursive: true });
    await fs.writeFile(
      path.join(workspaceDir, '.agents', 'skills', 'review', 'SKILL.md'),
      '---\nname: review\ndescription: Code review skill\n---\n',
    );

    engine = new WorkbenchEngine({
      homeDir: tmpHome,
      spawnFn: spawnFn as unknown as typeof import('node:child_process').spawn,
    });

    await engine.profiles.createProfile({
      id: 'dev',
      name: 'Dev',
      includeDefaultCustomizations: false,
    });

    const session = await engine.createSession({
      profileId: 'dev',
      workspacePath: workspaceDir,
    });
    expect(session.title).toBe(path.basename(workspaceDir));

    await engine.sendPrompt(session.id, {
      text: '请分析这张架构截图中的性能瓶颈',
      images: [{ mimeType: 'image/png', data: 'AQIDBA==', name: 'arch.png' }],
      wait: true,
    });

    const updated = engine.sessions.getSession(session.id);
    expect(updated.title).toBe('请分析这张架构截图中的性能瓶颈');

    expect(capturedPrompts[0]).toEqual([
      { type: 'text', text: '请分析这张架构截图中的性能瓶颈' },
      { type: 'image', data: 'AQIDBA==', mimeType: 'image/png' },
    ]);

    const events = engine.sessions.listEvents(session.id);
    const userEv = events.find((e) => e.eventType === 'user_message');
    expect(userEv?.payload.images).toEqual([
      { mimeType: 'image/png', data: 'AQIDBA==', name: 'arch.png' },
    ]);
    expect(userEv?.payload.sessionTitle).toBe('请分析这张架构截图中的性能瓶颈');

    const cmds = await engine.listSessionCommands(session.id);
    expect(cmds.map((c) => c.name)).toContain('review');
    expect(cmds.map((c) => c.name)).toContain('plan');
  });
});
