// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  ApprovalRecord,
  ModelDiscoveryResult,
  NormalizedSessionEvent,
  PluginSummary,
  ProfileView,
  SessionRecord,
  SlashCommandItem,
  WorkspaceContextEntry,
} from '@anything-agy/protocol';
import { WorkbenchApiClient, type HostPluginInfo } from '../src/api/client';
import { App } from '../src/App';
import { createWorkbenchStore } from '../src/store/workbench-store';

function makeProfile(overrides: Partial<ProfileView> = {}): ProfileView {
  return {
    id: 'dev',
    name: '开发 Profile',
    description: '开发专用隔离环境',
    defaultModelId: 'gemini-2.5-pro',
    defaultThoughtLevel: 'high',
    defaultApprovalPolicy: 'interactive',
    authMode: 'oauth',
    includeDefaultCustomizations: true,
    configRevision: 1,
    createdAt: '2026-12-06T00:00:00.000Z',
    updatedAt: '2026-12-06T00:00:00.000Z',
    hasApiKey: false,
    runtimeStatus: 'stopped',
    ...overrides,
  };
}

function makeMockClient(overrides: Partial<WorkbenchApiClient> = {}): WorkbenchApiClient {
  const defaultProfile = makeProfile();
  const base = {
    getToken: vi.fn(() => null as string | null),
    setToken: vi.fn(),
    clearToken: vi.fn(),
    getHealth: vi.fn(async () => ({
      status: 'ok' as const,
      agyVersion: '1.5.25',
      authRequired: false,
    })),
    listProfiles: vi.fn(async () => [defaultProfile]),
    getProfile: vi.fn(async () => defaultProfile),
    createProfile: vi.fn(async (input) => makeProfile({ id: input.id, name: input.name })),
    updateProfile: vi.fn(async (_id, patch) => makeProfile({ ...patch, defaultModelId: patch.defaultModelId ?? undefined, defaultThoughtLevel: patch.defaultThoughtLevel ?? undefined })),
    cloneProfile: vi.fn(async (_id, input) => makeProfile({ id: input.newId, name: input.name })),
    deleteProfile: vi.fn(async () => {}),
    getProfileModels: vi.fn(async (): Promise<ModelDiscoveryResult> => ({
      models: [{ modelId: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' }],
      modes: [{ id: 'default', name: 'Default' }],
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          currentValue: 'gemini-2.5-pro',
          options: [
            { value: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' },
            { value: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' },
          ],
        },
        {
          id: 'thought_level',
          name: 'Thought Level',
          currentValue: 'high',
          options: [
            { value: 'low', name: 'Low' },
            { value: 'medium', name: 'Medium' },
            { value: 'high', name: 'High' },
          ],
        },
      ],
    })),
    restartProfile: vi.fn(async () => makeProfile({ runtimeStatus: 'running' })),
    getRules: vi.fn(async () => '# Initial Rules'),
    putRules: vi.fn(async () => makeProfile({ configRevision: 2 })),
    getMcpConfig: vi.fn(async () => ({ mcpServers: { demo: { command: 'node' } } })),
    putMcpConfig: vi.fn(async () => makeProfile({ configRevision: 2 })),
    getSettings: vi.fn(async () => ({
      agentMode: 'default',
      toolPermission: 'request-review',
      enableTerminalSandbox: true,
      allowNonWorkspaceAccess: false,
    })),
    putSettings: vi.fn(async (_id, patch) => ({
      settings: {
        agentMode: patch.agentMode ?? 'default',
        toolPermission: patch.toolPermission ?? 'request-review',
        enableTerminalSandbox: patch.enableTerminalSandbox ?? true,
        allowNonWorkspaceAccess: patch.allowNonWorkspaceAccess ?? false,
      },
      profile: makeProfile({ configRevision: 2 }),
    })),
    setSecret: vi.fn(async () => makeProfile({ hasApiKey: true, configRevision: 2 })),
    deleteSecret: vi.fn(async () => makeProfile({ authMode: 'oauth', hasApiKey: false, configRevision: 2 })),
    listProfilePlugins: vi.fn(async (): Promise<PluginSummary[]> => [
      {
        name: 'agi-plugin',
        displayName: 'AGI Plugin',
        version: '1.0.0',
        enabled: true,
        path: '/tmp/plugins/agi-plugin',
        hasData: true,
      },
    ]),
    listHostPlugins: vi.fn(async (): Promise<HostPluginInfo[]> => [
      {
        id: 'memloom',
        sourceDirName: 'memloom',
        name: 'memloom',
        displayName: 'Memloom',
        version: '0.2.3',
        path: '/host/plugins/memloom',
      },
    ]),
    clonePluginFromHost: vi.fn(async (_id, input): Promise<PluginSummary> => ({
      name: input.pluginName,
      enabled: true,
      path: `/tmp/plugins/${input.pluginName}`,
      hasData: false,
    })),
    installPlugin: vi.fn(async () => ({ installed: [] })),
    togglePlugin: vi.fn(async (_id, name, enabled): Promise<PluginSummary> => ({
      name,
      enabled,
      path: `/tmp/plugins/${name}`,
      hasData: false,
    })),
    uninstallPlugin: vi.fn(async () => {}),
    listSessions: vi.fn(async (): Promise<SessionRecord[]> => []),
    createSession: vi.fn(async () => {
      throw new Error('not mocked');
    }),
    getSession: vi.fn(async () => {
      throw new Error('not mocked');
    }),
    closeSession: vi.fn(async () => {
      throw new Error('not mocked');
    }),
    deleteSession: vi.fn(async () => {}),
    getSessionMessages: vi.fn(async () => {
      throw new Error('not mocked');
    }),
    sendPrompt: vi.fn(async () => ({ turnId: 't1', status: 'running' })),
    cancelSession: vi.fn(async () => {}),
    updateSessionConfig: vi.fn(async () => {
      throw new Error('not mocked');
    }),
    switchSessionProfile: vi.fn(async () => {
      throw new Error('not mocked');
    }),
    listSessionContextFiles: vi.fn(async (): Promise<WorkspaceContextEntry[]> => []),
    listSessionCommands: vi.fn(async (): Promise<SlashCommandItem[]> => []),
    listApprovals: vi.fn(async (): Promise<ApprovalRecord[]> => []),
    resolveApproval: vi.fn(async () => {
      throw new Error('not mocked');
    }),
    listFs: vi.fn(async () => ({ currentPath: null, parentPath: null, entries: [] })),
    pickDirectory: vi.fn(async () => ({ path: null, cancelled: true })),
    openSessionEventStream: vi.fn(() => ({ close: vi.fn() })),
    openGlobalEventStream: vi.fn(() => ({ close: vi.fn() })),
  };

  return Object.assign(base, overrides) as unknown as WorkbenchApiClient;
}

describe('Web Workbench Part 1 (AuthGate, ProfileSettingsDrawer, WorkbenchApiClient SSE)', () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('shows AuthGateModal when authRequired=true without token and loads profiles after valid token submission', async () => {
    const user = userEvent.setup();
    let storedToken: string | null = null;
    const listProfiles = vi.fn(async () => {
      if (storedToken !== 'valid-secret') {
        throw Object.assign(new Error('Unauthorized'), { code: 'UNAUTHORIZED', statusCode: 401 });
      }
      return [makeProfile({ id: 'prod', name: '生产环境' })];
    });

    const client = makeMockClient({
      getToken: vi.fn(() => storedToken),
      setToken: vi.fn((t: string) => {
        storedToken = t;
      }),
      clearToken: vi.fn(() => {
        storedToken = null;
      }),
      getHealth: vi.fn(async () => ({
        status: 'ok' as const,
        agyVersion: '1.5.25',
        authRequired: true,
      })),
      listProfiles,
    });

    const store = createWorkbenchStore(client);
    render(<App store={store} />);

    // Modal should appear
    const input = await screen.findByLabelText(/Bearer Token/i);
    expect(screen.queryByText('生产环境')).not.toBeInTheDocument();

    // Invalid token shows error
    await user.type(input, 'wrong-token');
    await user.click(screen.getByRole('button', { name: /验证并进入/i }));
    await screen.findByText(/令牌无效|Unauthorized/i);

    // Valid token succeeds and loads profiles
    await user.clear(input);
    await user.type(input, 'valid-secret');
    await user.click(screen.getByRole('button', { name: /验证并进入/i }));

    await screen.findByRole('button', { name: 'Profile 设置' });
    expect(store.getState().profiles[0]?.name).toBe('生产环境');
    expect(screen.queryByLabelText(/Bearer Token/i)).not.toBeInTheDocument();
  });

  it('supports all 5 ProfileSettingsDrawer tabs, MCP JSON validation, plugin clone/uninstall, API key write-only & model probe fallback', async () => {
    const user = userEvent.setup();
    let currentProfile = makeProfile();
    const putRules = vi.fn(async () => {
      currentProfile = makeProfile({ configRevision: 2 });
      return currentProfile;
    });
    const putMcpConfig = vi.fn(async () => currentProfile);
    const clonePluginFromHost = vi.fn(async (_id: string, input: { pluginName: string }) => ({
      name: input.pluginName,
      enabled: true,
      path: `/tmp/plugins/${input.pluginName}`,
      hasData: false,
    }));
    const uninstallPlugin = vi.fn(async () => {});
    const updateProfile = vi.fn(async (_id: string, patch: Record<string, unknown>) => {
      currentProfile = makeProfile({
        ...currentProfile,
        ...(patch as Partial<ProfileView>),
        hasApiKey: patch.apiKey ? true : currentProfile.hasApiKey,
      });
      return currentProfile;
    });

    // Probe fails on first call to test fallback to manual input!
    const getProfileModels = vi.fn(async () => {
      throw new Error('ACP probe failed');
    });

    const client = makeMockClient({
      listProfiles: vi.fn(async () => [currentProfile]),
      getProfileModels,
      putRules,
      putMcpConfig,
      clonePluginFromHost,
      uninstallPlugin,
      updateProfile,
    });

    const store = createWorkbenchStore(client);
    render(<App store={store} />);

    await user.click(await screen.findByRole('button', { name: 'Profile 设置' }));

    const drawer = await screen.findByRole('dialog', { name: /Profile 设置/i });

    // 1. Overview tab: model probe failed -> falls back to editable text input
    await screen.findByText(/模型探测失败|手动输入/i);
    const modelInput = within(drawer).getByLabelText(/默认模型 ID/i);
    expect(modelInput.tagName).toBe('INPUT');
    await user.clear(modelInput);
    await user.type(modelInput, 'gemini-2.5-flash-custom');
    await user.click(within(drawer).getByRole('button', { name: /保存概览/i }));
    await waitFor(() => {
      expect(updateProfile).toHaveBeenCalledWith(
        'dev',
        expect.objectContaining({ defaultModelId: 'gemini-2.5-flash-custom' }),
      );
    });

    // 2. Rules tab (AGENTS.md)
    await user.click(within(drawer).getByRole('tab', { name: /规则/i }));
    const rulesEditor = await within(drawer).findByLabelText(/AGENTS\.md/i);
    expect(rulesEditor).toHaveValue('# Initial Rules');
    await user.clear(rulesEditor);
    await user.type(rulesEditor, '# Strict Rules');
    await user.click(within(drawer).getByRole('button', { name: /保存规则/i }));
    await waitFor(() => {
      expect(putRules).toHaveBeenCalledWith('dev', '# Strict Rules');
    });

    // 3. Plugins tab: clone from host & uninstall with purgeData=false by default
    await user.click(within(drawer).getByRole('tab', { name: /插件管理/i }));
    await within(drawer).findByText('AGI Plugin');
    await within(drawer).findByText('Memloom');

    const cloneBtn = within(drawer).getByRole('button', { name: /克隆.*Memloom|一键克隆/i });
    await user.click(cloneBtn);
    await waitFor(() => {
      expect(clonePluginFromHost).toHaveBeenCalledWith('dev', { pluginName: 'memloom' });
    });

    const purgeSwitch = within(drawer).getByRole('switch', { name: /同时清空记忆数据/i });
    expect(purgeSwitch).toHaveAttribute('aria-checked', 'false');
    const uninstallBtn = within(drawer).getAllByRole('button', { name: /卸载/i })[0]!;
    await user.click(uninstallBtn);
    await waitFor(() => {
      expect(uninstallPlugin).toHaveBeenCalledWith('dev', 'agi-plugin', { purgeData: false });
    });

    // 4. MCP tab: invalid JSON disables save and shows syntax error
    await user.click(within(drawer).getByRole('tab', { name: /MCP 配置/i }));
    const mcpTextarea = await within(drawer).findByLabelText(/mcp_config\.json/i);
    const saveMcpBtn = within(drawer).getByRole('button', { name: /保存 MCP/i });

    fireEvent.change(mcpTextarea, { target: { value: '{ invalid json' } });
    expect(within(drawer).getByText(/JSON 语法错误/i)).toBeInTheDocument();
    expect(saveMcpBtn).toBeDisabled();
    expect(putMcpConfig).not.toHaveBeenCalled();

    fireEvent.change(mcpTextarea, {
      target: { value: JSON.stringify({ mcpServers: { fs: { command: 'npx' } } }) },
    });
    expect(saveMcpBtn).toBeEnabled();
    await user.click(saveMcpBtn);
    await waitFor(() => {
      expect(putMcpConfig).toHaveBeenCalledWith('dev', {
        mcpServers: { fs: { command: 'npx' } },
      });
    });

    // 5. Permissions & Auth tab: switching to gemini_api_key requires API key, never echoes plaintext
    await user.click(within(drawer).getByRole('tab', { name: /权限与认证/i }));
    const apiRadio = within(drawer).getByRole('radio', { name: /GEMINI_API_KEY/i });
    await user.click(apiRadio);

    const saveAuthBtn = within(drawer).getByRole('button', { name: /保存认证/i });
    await user.click(saveAuthBtn);
    expect(within(drawer).getByText(/请先输入.*API Key/i)).toBeInTheDocument();

    const keyInput = within(drawer).getByLabelText(/API Key/i);
    await user.type(keyInput, 'sk-secret-999');
    await user.click(saveAuthBtn);

    await waitFor(() => {
      expect(updateProfile).toHaveBeenCalledWith(
        'dev',
        expect.objectContaining({ authMode: 'gemini_api_key', apiKey: 'sk-secret-999' }),
      );
    });
    // Plaintext must NOT remain visible or be echoed back
    expect(keyInput).toHaveValue('');
    expect(drawer.textContent).not.toContain('sk-secret-999');
    expect(within(drawer).getByText(/已配置密钥/i)).toBeInTheDocument();
    expect(document.querySelectorAll('select, input[type="checkbox"], input[type="radio"]')).toHaveLength(0);
  });

  it('closes old EventSource on error and reconnects with fresh SSE ticket and afterSeq', async () => {
    vi.useFakeTimers();

    const createdSources: FakeEventSource[] = [];
    class FakeEventSource {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSED = 2;

      readonly url: string;
      readyState = FakeEventSource.OPEN;
      onopen: ((ev: Event) => void) | null = null;
      onerror: ((ev: Event) => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      closed = false;
      private listeners = new Map<string, Array<(ev: MessageEvent) => void>>();

      constructor(url: string) {
        this.url = url;
        createdSources.push(this);
      }

      addEventListener(type: string, listener: (ev: MessageEvent) => void): void {
        const list = this.listeners.get(type) ?? [];
        list.push(listener);
        this.listeners.set(type, list);
      }

      removeEventListener(): void {}

      emit(type: string, data: unknown): void {
        const event = { data: JSON.stringify(data) } as MessageEvent;
        for (const fn of this.listeners.get(type) ?? []) {
          fn(event);
        }
      }

      triggerError(): void {
        this.onerror?.(new Event('error'));
      }

      close = vi.fn(() => {
        this.closed = true;
        this.readyState = FakeEventSource.CLOSED;
      });
    }

    let ticketCount = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/v1/auth/sse-ticket')) {
        ticketCount += 1;
        return new Response(JSON.stringify({ ticket: `ticket-${ticketCount}`, expiresInMs: 30000 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('{}', { status: 404 });
    });

    const storage = {
      getItem: vi.fn(() => 'bearer-123'),
      setItem: vi.fn(),
      removeItem: vi.fn(),
    };

    const client = new WorkbenchApiClient({
      storage,
      fetchImpl: fetchMock as unknown as typeof fetch,
      eventSourceImpl: FakeEventSource as unknown as typeof EventSource,
      reconnectBaseDelayMs: 500,
      reconnectMaxDelayMs: 4000,
    });

    const received: NormalizedSessionEvent[] = [];
    const sub = client.openSessionEventStream('s1', {
      authRequired: true,
      initialAfterSeq: 0,
      onEvent: (ev) => received.push(ev),
    });

    // Wait for first ticket fetch + EventSource creation
    await vi.waitFor(() => {
      expect(createdSources).toHaveLength(1);
    });
    expect(createdSources[0]!.url).toBe('/api/v1/sessions/s1/events?afterSeq=0&ticket=ticket-1');

    // Receive seq 1 & seq 2
    createdSources[0]!.emit('agent_message_chunk', {
      seq: 1,
      sessionId: 's1',
      eventType: 'agent_message_chunk',
      payload: { text: 'hi' },
      createdAt: '2026-12-06T00:00:01.000Z',
    });
    createdSources[0]!.emit('turn_completed', {
      seq: 2,
      sessionId: 's1',
      eventType: 'turn_completed',
      payload: { stopReason: 'end_turn' },
      createdAt: '2026-12-06T00:00:02.000Z',
    });
    expect(received.map((e) => e.seq)).toEqual([1, 2]);

    // Trigger disconnect error -> must close old ES immediately!
    createdSources[0]!.triggerError();
    expect(createdSources[0]!.close).toHaveBeenCalledTimes(1);

    // Advance timer for reconnect
    await vi.advanceTimersByTimeAsync(500);
    await vi.waitFor(() => {
      expect(createdSources).toHaveLength(2);
    });
    expect(createdSources[1]!.url).toBe('/api/v1/sessions/s1/events?afterSeq=2&ticket=ticket-2');
    expect(ticketCount).toBe(2);

    // Closing subscription prevents future reconnects
    sub.close();
    expect(createdSources[1]!.close).toHaveBeenCalledTimes(1);
    createdSources[1]!.triggerError();
    await vi.advanceTimersByTimeAsync(5000);
    expect(createdSources).toHaveLength(2);
  });

  it('filters tabs via sidebar search, switches profiles inside modal, and closes on Escape', async () => {
    const user = userEvent.setup();
    const devProfile = makeProfile({ id: 'dev', name: '开发 Profile' });
    const docsProfile = makeProfile({ id: 'docs', name: '文档 Profile', runtimeStatus: 'running' });

    const client = makeMockClient({
      listProfiles: vi.fn(async () => [devProfile, docsProfile]),
    });

    const store = createWorkbenchStore(client);
    render(<App store={store} />);

    await user.click(await screen.findByRole('button', { name: 'Profile 设置' }));

    const dialog = await screen.findByRole('dialog', { name: /Profile 设置/i });

    // Search filters left tabs
    const searchInput = within(dialog).getByLabelText(/搜索设置/i);
    await user.type(searchInput, '插件');
    expect(within(dialog).getByRole('tab', { name: /插件管理/i })).toBeInTheDocument();
    expect(within(dialog).queryByRole('tab', { name: /MCP 配置/i })).not.toBeInTheDocument();

    await user.clear(searchInput);
    expect(within(dialog).getByRole('tab', { name: /MCP 配置/i })).toBeInTheDocument();

    // Switch target profile from left Profiles section
    const docsBtn = within(dialog).getByRole('button', { name: /文档 Profile/i });
    await user.click(docsBtn);
    await waitFor(() => {
      expect(within(dialog).getByDisplayValue('文档 Profile')).toBeInTheDocument();
    });

    // Escape key closes modal
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: /Profile 设置/i })).not.toBeInTheDocument();
    });
  });

  it('hides Sidebar brand/profiles panels and allows creating a profile inside ProfileSettingsDrawer', async () => {
    const user = userEvent.setup();
    const createProfile = vi.fn(async (input: { id: string; name: string }) =>
      makeProfile({ id: input.id, name: input.name }),
    );
    const client = makeMockClient({ createProfile });
    const store = createWorkbenchStore(client);
    render(<App store={store} />);

    await screen.findByText('Sessions');
    expect(screen.queryByText('Antigravity')).not.toBeInTheDocument();
    expect(screen.queryByText('Profiles')).not.toBeInTheDocument();

    await user.click(screen.getAllByRole('button', { name: 'Profile 设置' })[0]!);
    const dialog = await screen.findByRole('dialog', { name: /Profile 设置/i });

    await user.click(within(dialog).getByRole('button', { name: '新建 Profile' }));
    await user.type(within(dialog).getByLabelText(/Profile ID/i), 'qa-bot');
    await user.type(within(dialog).getByLabelText(/显示名称/i), '质量测试');
    await user.click(within(dialog).getByRole('button', { name: '创建 Profile' }));

    await waitFor(() => {
      expect(createProfile).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'qa-bot', name: '质量测试' }),
      );
    });
    expect(within(dialog).getByDisplayValue('质量测试')).toBeInTheDocument();
  });
});
