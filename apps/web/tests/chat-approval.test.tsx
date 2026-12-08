// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  ApprovalRecord,
  GlobalSseEvent,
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
    runtimeStatus: 'running',
    ...overrides,
  };
}

function makeSession(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id: 'sess-1',
    profileId: 'dev',
    workspacePath: 'C:\\repo\\demo',
    additionalDirs: ['C:\\repo\\shared'],
    title: '认证重构会话',
    modelId: 'gemini-2.5-pro',
    thoughtLevel: 'high',
    mode: 'default',
    approvalPolicy: 'interactive',
    status: 'idle',
    source: 'web',
    createdAt: '2026-12-06T00:00:00.000Z',
    updatedAt: '2026-12-06T00:00:00.000Z',
    ...overrides,
  };
}

function makeMockClient(overrides: Partial<WorkbenchApiClient> = {}): WorkbenchApiClient {
  const defaultProfile = makeProfile();
  const defaultSession = makeSession();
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
    updateProfile: vi.fn(async (_id, patch) =>
      makeProfile({
        ...patch,
        defaultModelId: patch.defaultModelId ?? undefined,
        defaultThoughtLevel: patch.defaultThoughtLevel ?? undefined,
      }),
    ),
    cloneProfile: vi.fn(async (_id, input) => makeProfile({ id: input.newId, name: input.name })),
    deleteProfile: vi.fn(async () => {}),
    getProfileModels: vi.fn(async (): Promise<ModelDiscoveryResult> => ({
      models: [{ modelId: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' }],
      modes: [
        { id: 'default', name: 'Default' },
        { id: 'plan', name: 'Plan' },
      ],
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
            { value: 'xhigh', name: 'XHigh' },
            { value: 'max', name: 'Max' },
          ],
        },
      ],
    })),
    restartProfile: vi.fn(async () => makeProfile({ runtimeStatus: 'running' })),
    getRules: vi.fn(async () => '# Rules'),
    putRules: vi.fn(async () => makeProfile({ configRevision: 2 })),
    getMcpConfig: vi.fn(async () => ({ mcpServers: {} })),
    putMcpConfig: vi.fn(async () => makeProfile({ configRevision: 2 })),
    getSettings: vi.fn(async () => ({})),
    putSettings: vi.fn(async () => ({ settings: {}, profile: makeProfile() })),
    setSecret: vi.fn(async () => makeProfile({ hasApiKey: true })),
    deleteSecret: vi.fn(async () => makeProfile({ hasApiKey: false })),
    listProfilePlugins: vi.fn(async (): Promise<PluginSummary[]> => []),
    listHostPlugins: vi.fn(async (): Promise<HostPluginInfo[]> => []),
    clonePluginFromHost: vi.fn(async () => {
      throw new Error('not mocked');
    }),
    installPlugin: vi.fn(async () => ({ installed: [] })),
    togglePlugin: vi.fn(async () => {
      throw new Error('not mocked');
    }),
    uninstallPlugin: vi.fn(async () => {}),
    listSessions: vi.fn(async (): Promise<SessionRecord[]> => [defaultSession]),
    createSession: vi.fn(async () => defaultSession),
    getSession: vi.fn(async () => defaultSession),
    closeSession: vi.fn(async (id: string) => makeSession({ id, status: 'closed' })),
    deleteSession: vi.fn(async () => {}),
    getSessionMessages: vi.fn(async (id: string) => ({
      session: makeSession({ id }),
      events: [] as NormalizedSessionEvent[],
      approvals: [] as ApprovalRecord[],
    })),
    sendPrompt: vi.fn(async () => ({ turnId: 't1', status: 'running' })),
    cancelSession: vi.fn(async () => {}),
    updateSessionConfig: vi.fn(async (id, patch) => makeSession({ id, ...patch })),
    switchSessionProfile: vi.fn(async (id, profileId) => makeSession({ id, profileId })),
    listSessionContextFiles: vi.fn(async (): Promise<WorkspaceContextEntry[]> => []),
    listSessionCommands: vi.fn(async (): Promise<SlashCommandItem[]> => []),
    listApprovals: vi.fn(async (): Promise<ApprovalRecord[]> => []),
    resolveApproval: vi.fn(async (id: string, optionId: string): Promise<ApprovalRecord> => ({
      id,
      sessionId: 'sess-1',
      profileId: 'dev',
      rpcRequestId: 'rpc-1',
      toolName: 'edit_file',
      toolTitle: '修改 src/auth.ts',
      toolKind: 'edit',
      rawInput: {},
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ],
      status: 'allowed',
      selectedOptionId: optionId,
      resolvedBy: 'user',
      createdAt: '2026-12-06T00:00:00.000Z',
      resolvedAt: '2026-12-06T00:00:01.000Z',
    })),
    listFs: vi.fn(async () => ({ currentPath: null, parentPath: null, entries: [] })),
    pickDirectory: vi.fn(async () => ({ path: null, cancelled: true })),
    openSessionEventStream: vi.fn(() => ({ close: vi.fn() })),
    openGlobalEventStream: vi.fn(() => ({ close: vi.fn() })),
  };

  return Object.assign(base, overrides) as unknown as WorkbenchApiClient;
}

describe('Web Workbench Part 2 (ChatHeader, MessageStream, ApprovalQueueBar, PromptComposer)', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('renders streaming thought block, tool card with diff, inline Allow/Deny approval, markdown reply and handles Allow click', async () => {
    const user = userEvent.setup();
    let emitSessionEvent: ((ev: NormalizedSessionEvent) => void) | undefined;
    const resolveApproval = vi.fn(async (id: string, optionId: string): Promise<ApprovalRecord> => ({
      id,
      sessionId: 'sess-1',
      profileId: 'dev',
      rpcRequestId: 'rpc-1',
      toolName: 'edit_file',
      toolTitle: '修改 src/auth.ts',
      toolKind: 'edit',
      rawInput: { path: 'src/auth.ts' },
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ],
      status: 'allowed',
      selectedOptionId: optionId,
      resolvedBy: 'user',
      createdAt: '2026-12-06T00:00:00.000Z',
      resolvedAt: '2026-12-06T00:00:02.000Z',
    }));

    const client = makeMockClient({
      resolveApproval,
      openSessionEventStream: vi.fn((_sid, handlers) => {
        emitSessionEvent = handlers.onEvent;
        return { close: vi.fn() };
      }),
    });

    const store = createWorkbenchStore(client);
    // Stub EventSource globally so workbench-store opens SSE streams
    vi.stubGlobal('EventSource', vi.fn());

    render(<App store={store} />);

    // Select session from sidebar
    const sessionBtn = await screen.findByRole('button', { name: /认证重构会话/i });
    await user.click(sessionBtn);

    await waitFor(() => {
      expect(emitSessionEvent).toBeDefined();
    });

    // Push user_message -> agent_thought_chunk -> tool_call (with diff) -> approval_requested
    emitSessionEvent!({
      seq: 1,
      sessionId: 'sess-1',
      eventType: 'user_message',
      payload: { text: '修复 src/auth.ts 的空令牌校验' },
      createdAt: '2026-12-06T00:00:01.000Z',
    });
    emitSessionEvent!({
      seq: 2,
      sessionId: 'sess-1',
      eventType: 'agent_thought_chunk',
      payload: {
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: '需要检查空白字符串绕过场景' },
      },
      createdAt: '2026-12-06T00:00:02.000Z',
    });
    emitSessionEvent!({
      seq: 3,
      sessionId: 'sess-1',
      eventType: 'tool_call',
      payload: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-1',
        name: 'edit_file',
        title: '修改 src/auth.ts',
        kind: 'edit',
        status: 'in_progress',
        rawInput: { path: 'src/auth.ts' },
        content: [
          {
            type: 'diff',
            path: 'src/auth.ts',
            oldText: 'if (token == null) return false;',
            newText: 'if (!token?.trim()) return false;',
          },
        ],
      },
      createdAt: '2026-12-06T00:00:03.000Z',
    });
    emitSessionEvent!({
      seq: 4,
      sessionId: 'sess-1',
      eventType: 'approval_requested',
      payload: {
        approval: {
          id: 'appr-1',
          sessionId: 'sess-1',
          profileId: 'dev',
          rpcRequestId: 'rpc-1',
          toolName: 'edit_file',
          toolTitle: '修改 src/auth.ts',
          toolKind: 'edit',
          rawInput: { path: 'src/auth.ts' },
          options: [
            { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
            { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
          ],
          status: 'pending',
          createdAt: '2026-12-06T00:00:04.000Z',
        },
      },
      createdAt: '2026-12-06T00:00:04.000Z',
    });

    // User message appears; thought block MUST NOT appear before turn_completed
    await screen.findByText('修复 src/auth.ts 的空令牌校验');
    expect(screen.queryByRole('button', { name: /思考过程/i })).not.toBeInTheDocument();
    expect(screen.getByTestId('turn-working-indicator')).toBeInTheDocument();

    // Tool call is collapsed by default; diff & rawInput only appear after clicking the tool row
    const streamArea = screen.getByTestId('message-stream');
    const toolToggle = await within(streamArea).findByTestId('tool-toggle-tc-1');
    expect(toolToggle).toHaveAttribute('aria-expanded', 'false');
    expect(within(streamArea).queryByText(/if \(token == null\) return false;/)).not.toBeInTheDocument();

    await user.click(toolToggle);
    expect(toolToggle).toHaveAttribute('aria-expanded', 'true');
    await within(streamArea).findByText(/if \(token == null\) return false;/);
    await within(streamArea).findByText(/if \(!token\?\.trim\(\)\) return false;/);

    // Inline Allow / Deny buttons
    const allowBtn = within(streamArea).getByRole('button', { name: /^Allow$/i });
    const denyBtn = within(streamArea).getByRole('button', { name: /^Deny$/i });
    expect(denyBtn).toBeInTheDocument();

    await user.click(allowBtn);
    await waitFor(() => {
      expect(resolveApproval).toHaveBeenCalledWith('appr-1', 'allow');
    });

    // Push approval_resolved -> agent_message_chunk -> turn_completed
    emitSessionEvent!({
      seq: 5,
      sessionId: 'sess-1',
      eventType: 'approval_resolved',
      payload: {
        approval: {
          id: 'appr-1',
          sessionId: 'sess-1',
          profileId: 'dev',
          rpcRequestId: 'rpc-1',
          toolName: 'edit_file',
          toolTitle: '修改 src/auth.ts',
          toolKind: 'edit',
          rawInput: {},
          options: [
            { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
            { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
          ],
          status: 'allowed',
          selectedOptionId: 'allow',
          resolvedBy: 'user',
          createdAt: '2026-12-06T00:00:04.000Z',
          resolvedAt: '2026-12-06T00:00:05.000Z',
        },
      },
      createdAt: '2026-12-06T00:00:05.000Z',
    });
    emitSessionEvent!({
      seq: 6,
      sessionId: 'sess-1',
      eventType: 'agent_message_chunk',
      payload: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '已修复完成：\n```ts\nconst ok = true;\n```' },
      },
      createdAt: '2026-12-06T00:00:06.000Z',
    });
    emitSessionEvent!({
      seq: 7,
      sessionId: 'sess-1',
      eventType: 'turn_completed',
      payload: { stopReason: 'end_turn', usage: { totalTokens: 42 } },
      createdAt: '2026-12-06T00:00:07.000Z',
    });

    await screen.findByText(/已修复完成：/);
    await screen.findByText(/const ok = true;/);
    expect(store.getState().sessions.find((s) => s.id === 'sess-1')?.status).toBe('idle');

    // Thought block appears ONLY after turn_completed, collapsed by default and expandable on click
    const thoughtToggle = await screen.findByRole('button', { name: /思考过程/i });
    expect(thoughtToggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('需要检查空白字符串绕过场景')).not.toBeInTheDocument();
    await user.click(thoughtToggle);
    expect(thoughtToggle).toHaveAttribute('aria-expanded', 'true');
    await screen.findByText('需要检查空白字符串绕过场景');
  });

  it('disables send button and enables cancelSession button when session is running', async () => {
    const user = userEvent.setup();
    const runningSession = makeSession({ id: 'sess-run', status: 'running' });
    const sendPrompt = vi.fn(async () => ({ turnId: 't2', status: 'running' }));
    const cancelSession = vi.fn(async () => {});

    const client = makeMockClient({
      listSessions: vi.fn(async () => [runningSession]),
      getSessionMessages: vi.fn(async () => ({
        session: runningSession,
        events: [],
        approvals: [],
      })),
      sendPrompt,
      cancelSession,
    });

    const store = createWorkbenchStore(client);
    render(<App store={store} />);

    const sessionBtn = await screen.findByRole('button', { name: /认证重构会话/i });
    await user.click(sessionBtn);

    const sendBtn = await screen.findByRole('button', { name: /发送/i });
    expect(sendBtn).toBeDisabled();

    const textarea = screen.getByPlaceholderText(/Ask anything/i);
    await user.type(textarea, '不要重复发送');
    fireEvent.keyDown(textarea, { key: 'Enter', ctrlKey: true });
    expect(sendPrompt).not.toHaveBeenCalled();

    const cancelBtn = screen.getByRole('button', { name: /中断/i });
    expect(cancelBtn).toBeEnabled();
    await user.click(cancelBtn);
    await waitFor(() => {
      expect(cancelSession).toHaveBeenCalledWith('sess-run');
    });
  });

  it('shows ApprovalQueueBar badge on background API (Hermes) approval and switches to that session on click', async () => {
    const user = userEvent.setup();
    let emitGlobalEvent: ((ev: GlobalSseEvent) => void) | undefined;

    const webSession = makeSession({ id: 'sess-web', title: '前端当前会话', status: 'idle' });
    const hermesSession = makeSession({
      id: 'sess-hermes',
      title: 'Hermes 自动任务',
      status: 'running',
      source: 'api',
    });

    const getSessionMessages = vi.fn(async (id: string) => ({
      session: id === 'sess-hermes' ? hermesSession : webSession,
      events: [],
      approvals: [],
    }));

    const client = makeMockClient({
      listSessions: vi.fn(async () => [webSession, hermesSession]),
      getSessionMessages,
      openGlobalEventStream: vi.fn((handlers) => {
        emitGlobalEvent = handlers.onEvent;
        return { close: vi.fn() };
      }),
    });

    const store = createWorkbenchStore(client);
    vi.stubGlobal('EventSource', vi.fn());

    render(<App store={store} />);

    // Select sess-web as current active view
    const webBtn = await screen.findByRole('button', { name: /前端当前会话/i });
    await user.click(webBtn);

    await waitFor(() => {
      expect(emitGlobalEvent).toBeDefined();
    });

    // Background API session emits approval_requested via global SSE
    emitGlobalEvent!({
      type: 'approval_requested',
      approval: {
        id: 'appr-hermes-1',
        sessionId: 'sess-hermes',
        profileId: 'dev',
        rpcRequestId: 'rpc-99',
        toolName: 'run_command',
        toolTitle: '运行 git status',
        toolKind: 'execute',
        rawInput: { command: 'git status' },
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
        status: 'pending',
        createdAt: '2026-12-06T00:01:00.000Z',
      },
    });

    const queueBar = await screen.findByTestId('approval-queue-bar');
    expect(within(queueBar).getByText('1')).toBeInTheDocument();
    expect(within(queueBar).getByText(/Hermes 自动任务/)).toBeInTheDocument();

    const switchBtn = within(queueBar).getByRole('button', { name: /切换查看/i });
    await user.click(switchBtn);

    await waitFor(() => {
      expect(getSessionMessages).toHaveBeenCalledWith('sess-hermes');
    });
    expect(store.getState().activeSessionId).toBe('sess-hermes');
  });

  it('supports ChatHeader config updates, restart_pending one-click restart, and closed/runtime_error recovery hint', async () => {
    const user = userEvent.setup();
    const restartProfile = vi.fn(async () => makeProfile({ runtimeStatus: 'running' }));
    const updateSessionConfig = vi.fn(async (id: string, patch: Record<string, unknown>) =>
      makeSession({ id, status: 'closed', ...patch }),
    );
    const closedSession = makeSession({ id: 'sess-closed', status: 'closed' });

    const client = makeMockClient({
      listProfiles: vi.fn(async () => [makeProfile({ runtimeStatus: 'restart_pending' })]),
      listSessions: vi.fn(async () => [closedSession]),
      getSessionMessages: vi.fn(async () => ({
        session: closedSession,
        events: [
          {
            seq: 1,
            sessionId: 'sess-closed',
            eventType: 'runtime_error' as const,
            payload: { message: 'Process crashed' },
            createdAt: '2026-12-06T00:00:00.000Z',
          },
        ],
        approvals: [],
      })),
      restartProfile,
      updateSessionConfig,
    });

    const store = createWorkbenchStore(client);
    render(<App store={store} />);

    // restart_pending banner & one-click restart
    const restartBanner = await screen.findByTestId('restart-pending-banner');
    await user.click(within(restartBanner).getByRole('button', { name: /立即重启/i }));
    await waitFor(() => {
      expect(restartProfile).toHaveBeenCalledWith('dev');
    });

    // Select closed session and check composer controls + recovery hints
    await user.click(await screen.findByRole('button', { name: /认证重构会话/i }));
    await screen.findByText(/运行时异常：Process crashed/);
    await screen.findByText(/发送新消息将自动通过 session\/load 恢复会话上下文/);

    expect(document.querySelectorAll('select, input[type="checkbox"], input[type="radio"]')).toHaveLength(0);

    const modelCombo = await screen.findByRole('combobox', { name: 'Model' });
    await user.click(modelCombo);
    await user.click(await screen.findByRole('option', { name: 'Gemini 2.5 Flash' }));
    await waitFor(() => {
      expect(updateSessionConfig).toHaveBeenCalledWith('sess-closed', {
        modelId: 'gemini-2.5-flash',
      });
    });

    const thoughtCombo = screen.getByRole('combobox', { name: 'Thought' });
    await user.click(thoughtCombo);
    await user.click(await screen.findByRole('option', { name: 'Max' }));
    await waitFor(() => {
      expect(updateSessionConfig).toHaveBeenCalledWith('sess-closed', {
        thoughtLevel: 'max',
      });
    });

    const modeCombo = screen.getByRole('combobox', { name: 'Mode' });
    await user.click(modeCombo);
    await user.click(await screen.findByRole('option', { name: 'Plan' }));
    await waitFor(() => {
      expect(updateSessionConfig).toHaveBeenCalledWith('sess-closed', {
        mode: 'plan',
      });
    });
  });

  it('renders GFM tables, nested bold+code, emphasis, and file:/// reference chips without raw markdown syntax', async () => {
    const user = userEvent.setup();
    const mdSession = makeSession({ id: 'sess-md', status: 'idle' });
    const markdownText = [
      '### 阶段说明',
      '',
      '| 阶段 / 技能 | 核心机制 | 产物 |',
      '| :--- | :--- | :--- |',
      '| **阶段 1：`/ask-spec`** | 含 *Design It Twice* 与 `Testing Seams` | [AGENTS.md](file:///C:/Programs/dumb-coding/AGENTS.md) |',
    ].join('\n');

    const client = makeMockClient({
      listSessions: vi.fn(async () => [mdSession]),
      getSessionMessages: vi.fn(async () => ({
        session: mdSession,
        events: [
          {
            seq: 1,
            sessionId: 'sess-md',
            eventType: 'agent_message_chunk' as const,
            payload: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: markdownText },
            },
            createdAt: '2026-12-06T00:00:00.000Z',
          },
          {
            seq: 2,
            sessionId: 'sess-md',
            eventType: 'turn_completed' as const,
            payload: { stopReason: 'end_turn' },
            createdAt: '2026-12-06T00:00:01.000Z',
          },
        ],
        approvals: [],
      })),
    });

    const store = createWorkbenchStore(client);
    render(<App store={store} />);

    await user.click(await screen.findByRole('button', { name: /认证重构会话/i }));

    const table = await screen.findByRole('table');
    expect(within(table).getByRole('columnheader', { name: '阶段 / 技能' })).toBeInTheDocument();
    expect(screen.queryByText(/\| :--- \|/)).not.toBeInTheDocument();

    const codeEl = within(table).getByText('/ask-spec');
    expect(codeEl.tagName).toBe('CODE');
    expect(codeEl.closest('strong')).not.toBeNull();

    const emEl = within(table).getByText('Design It Twice');
    expect(emEl.tagName).toBe('EM');

    const fileChip = within(table).getByRole('button', { name: /AGENTS\.md/i });
    expect(fileChip).toHaveAttribute('title', expect.stringContaining('C:/Programs/dumb-coding/AGENTS.md'));
    expect(table.textContent).not.toContain('file:///');
  });

  it('groups consecutive tool calls, cleans File /C: path prefixes, keeps tool details collapsed, and updates working indicator', async () => {
    const user = userEvent.setup();
    let emitSessionEvent: ((ev: NormalizedSessionEvent) => void) | undefined;
    const runningSession = makeSession({ id: 'sess-tools', status: 'running' });

    const client = makeMockClient({
      listSessions: vi.fn(async () => [runningSession]),
      getSessionMessages: vi.fn(async () => ({
        session: runningSession,
        events: [],
        approvals: [],
      })),
      openSessionEventStream: vi.fn((_sid, handlers) => {
        emitSessionEvent = handlers.onEvent;
        return { close: vi.fn() };
      }),
    });

    const store = createWorkbenchStore(client);
    vi.stubGlobal('EventSource', vi.fn());
    render(<App store={store} />);

    await user.click(await screen.findByRole('button', { name: /认证重构会话/i }));
    await waitFor(() => {
      expect(emitSessionEvent).toBeDefined();
    });

    emitSessionEvent!({
      seq: 1,
      sessionId: 'sess-tools',
      eventType: 'user_message',
      payload: { text: '检查仓库 README 与 git 状态' },
      createdAt: '2026-12-06T00:00:01.000Z',
    });

    emitSessionEvent!({
      seq: 2,
      sessionId: 'sess-tools',
      eventType: 'tool_call',
      payload: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-read-1',
        name: 'read_file',
        title: 'File /C:/Programs/demo/README.md',
        kind: 'read',
        status: 'in_progress',
        rawInput: { Path: 'C:/Programs/demo/README.md' },
      },
      createdAt: '2026-12-06T00:00:02.000Z',
    });

    const workingIndicator = await screen.findByTestId('turn-working-indicator');
    expect(workingIndicator).toHaveTextContent(/正在读取：README\.md/);

    emitSessionEvent!({
      seq: 3,
      sessionId: 'sess-tools',
      eventType: 'tool_call_update',
      payload: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-read-1',
        status: 'completed',
        output: '# Demo README',
      },
      createdAt: '2026-12-06T00:00:03.000Z',
    });

    emitSessionEvent!({
      seq: 4,
      sessionId: 'sess-tools',
      eventType: 'tool_call',
      payload: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-cmd-1',
        name: 'run_command',
        title: 'git status -sb; Get-ChildItem -Exclude .git',
        kind: 'execute',
        status: 'completed',
        rawInput: { CommandLine: 'git status -sb' },
      },
      createdAt: '2026-12-06T00:00:04.000Z',
    });

    emitSessionEvent!({
      seq: 5,
      sessionId: 'sess-tools',
      eventType: 'turn_completed',
      payload: { stopReason: 'end_turn', usage: { totalTokens: 88 } },
      createdAt: '2026-12-06T00:00:06.000Z',
    });

    const streamArea = screen.getByTestId('message-stream');
    await within(streamArea).findByText('已完成 2 项工具调用');

    const readToggle = within(streamArea).getByTestId('tool-toggle-tc-read-1');
    expect(readToggle).toHaveAttribute('aria-expanded', 'false');
    expect(readToggle.textContent).toContain('README.md');
    expect(readToggle.textContent).not.toContain('File /C:');

    const cmdToggle = within(streamArea).getByTestId('tool-toggle-tc-cmd-1');
    expect(cmdToggle).toHaveAttribute('aria-expanded', 'false');
    expect(cmdToggle.textContent).toContain('GIT');
  });

  it('toggles Context Window popover on ring click without displaying quota/cost', async () => {
    const user = userEvent.setup();
    let emitSessionEvent: ((ev: NormalizedSessionEvent) => void) | undefined;
    const ctxSession = makeSession({ id: 'sess-ctx', status: 'idle' });

    const client = makeMockClient({
      listSessions: vi.fn(async () => [ctxSession]),
      getSessionMessages: vi.fn(async () => ({
        session: ctxSession,
        events: [],
        approvals: [],
      })),
      openSessionEventStream: vi.fn((_sid, handlers) => {
        emitSessionEvent = handlers.onEvent;
        return { close: vi.fn() };
      }),
    });

    const store = createWorkbenchStore(client);
    vi.stubGlobal('EventSource', vi.fn());
    render(<App store={store} />);

    await user.click(await screen.findByRole('button', { name: /认证重构会话/i }));
    await waitFor(() => {
      expect(emitSessionEvent).toBeDefined();
    });

    const trigger = await screen.findByTestId('context-window-trigger');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('context-window-popover')).not.toBeInTheDocument();

    // Push ACP usage_update with breakdown + cost (cost must NOT be rendered)
    emitSessionEvent!({
      seq: 1,
      sessionId: 'sess-ctx',
      eventType: 'usage_update',
      payload: {
        sessionUpdate: 'usage_update',
        used: 160800,
        size: 512000,
        instructionsTokens: 36000,
        cost: { amount: 0.5, currency: 'USD' },
      },
      createdAt: '2026-12-07T00:00:01.000Z',
    });

    await user.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');

    const popover = await screen.findByTestId('context-window-popover');
    expect(within(popover).getByText('Context Window')).toBeInTheDocument();
    expect(within(popover).getByText('31% used')).toBeInTheDocument();
    expect(within(popover).getByText('160.8K of 512K tokens')).toBeInTheDocument();
    expect(within(popover).getByText('Instructions and tools')).toBeInTheDocument();
    expect(within(popover).getByText('36K')).toBeInTheDocument();
    expect(within(popover).getByText('Conversation')).toBeInTheDocument();
    expect(within(popover).getByText('124.8K')).toBeInTheDocument();
    expect(within(popover).getByText('Free')).toBeInTheDocument();
    expect(within(popover).getByText('351.2K')).toBeInTheDocument();

    expect(popover.textContent).not.toMatch(/USD|0\.5|额度|Quota/i);

    // Click ring again to close
    await user.click(trigger);
    expect(screen.queryByTestId('context-window-popover')).not.toBeInTheDocument();

    // Push usage_update without breakdown
    emitSessionEvent!({
      seq: 2,
      sessionId: 'sess-ctx',
      eventType: 'usage_update',
      payload: {
        sessionUpdate: 'usage_update',
        used: 50000,
        size: 200000,
      },
      createdAt: '2026-12-07T00:00:02.000Z',
    });

    await user.click(trigger);
    const simplePopover = await screen.findByTestId('context-window-popover');
    expect(within(simplePopover).getByText('25% used')).toBeInTheDocument();
    expect(within(simplePopover).getByText('50K of 200K tokens')).toBeInTheDocument();
    expect(within(simplePopover).getByText('Used')).toBeInTheDocument();
    expect(within(simplePopover).getByText('50K')).toBeInTheDocument();
    expect(within(simplePopover).getByText('Free')).toBeInTheDocument();
    expect(within(simplePopover).getByText('150K')).toBeInTheDocument();

    // Escape closes popover
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByTestId('context-window-popover')).not.toBeInTheDocument();
    });
  });

  it('forks existing conversation to target Profile on switch, shows handoff divider, and defaults WorkspacePickerModal to Turbo + directory picker', async () => {
    const user = userEvent.setup();
    const p1 = makeProfile({ id: 'requirements', name: '需求分析' });
    const p2 = makeProfile({ id: 'planning', name: '计划撰写' });
    const sess = makeSession({ id: 'sess-switch', profileId: 'requirements', title: '测试会话' });
    const forkedSess = makeSession({ id: 'sess-forked', profileId: 'planning', title: '测试会话' });

    const switchSessionProfile = vi.fn(async (_id: string, _profileId: string) => forkedSess);
    const pickDirectory = vi.fn(async () => ({
      path: 'C:\\Projects\\PickedRepo',
      cancelled: false,
    }));
    const createSession = vi.fn(async (input) =>
      makeSession({ id: 'sess-new', profileId: input.profileId, workspacePath: input.workspacePath, mode: input.mode }),
    );
    const getSessionMessages = vi.fn(async (id: string) => {
      if (id === 'sess-forked') {
        return {
          session: forkedSess,
          events: [
            {
              seq: 1,
              sessionId: 'sess-forked',
              eventType: 'user_message' as const,
              payload: { text: '分析隔离需求' },
              createdAt: '2026-12-07T00:00:00.000Z',
            },
            {
              seq: 2,
              sessionId: 'sess-forked',
              eventType: 'session_info_update' as const,
              payload: {
                sessionUpdate: 'session_info_update',
                profileSwitch: {
                  fromProfileId: 'requirements',
                  fromProfileName: '需求分析',
                  toProfileId: 'planning',
                  toProfileName: '计划撰写',
                  forkedFromSessionId: 'sess-switch',
                },
              },
              createdAt: '2026-12-07T00:00:01.000Z',
            },
          ],
          approvals: [],
        };
      }
      return {
        session: sess,
        events: [
          {
            seq: 1,
            sessionId: 'sess-switch',
            eventType: 'user_message' as const,
            payload: { text: '分析隔离需求' },
            createdAt: '2026-12-07T00:00:00.000Z',
          },
        ],
        approvals: [],
      };
    });

    const client = makeMockClient({
      listProfiles: vi.fn(async () => [p1, p2]),
      listSessions: vi.fn(async () => [sess]),
      getSessionMessages,
      switchSessionProfile,
      pickDirectory,
      createSession,
    });

    const store = createWorkbenchStore(client);
    render(<App store={store} />);

    await user.click(await screen.findByRole('button', { name: /测试会话/i }));
    await screen.findByText('分析隔离需求');

    // ChatHeader Profile dropdown indicates fork when conversation already has messages
    const profileCombo = screen.getByRole('combobox', { name: 'Profile' });
    await user.click(profileCombo);
    const planOption = await screen.findByRole('option', { name: /计划撰写/i });
    expect(planOption.textContent).toContain('复制到此 Profile 继续');
    await user.click(planOption);

    await waitFor(() => {
      expect(switchSessionProfile).toHaveBeenCalledWith('sess-switch', 'planning');
      expect(getSessionMessages).toHaveBeenCalledWith('sess-forked');
    });
    expect(store.getState().activeSessionId).toBe('sess-forked');
    await screen.findByText(/已从「需求分析」复制并交接到「计划撰写」/);

    // Original session remains in requirements folder, forked session added under planning folder
    const tree = screen.getByTestId('sessions-tree');
    expect(within(tree).getByTestId('profile-folder-demo-requirements')).toBeInTheDocument();
    expect(within(tree).getByTestId('profile-folder-demo-planning')).toBeInTheDocument();

    // Open WorkspacePickerModal -> defaults to Turbo (auto) and supports pickDirectory
    await user.click(screen.getAllByRole('button', { name: /新建会话/i })[0]!);
    const modal = await screen.findByRole('dialog', { name: /新建隔离会话/i });
    expect(within(modal).getByRole('combobox', { name: /模式（Mode）/i })).toHaveTextContent(
      'Turbo (auto)',
    );

    const pickBtns = within(modal).getAllByRole('button', { name: /选择文件夹/i });
    await user.click(pickBtns[0]!);
    await waitFor(() => {
      expect(within(modal).getByLabelText(/工作区目录路径/i)).toHaveValue('C:\\Projects\\PickedRepo');
    });

    await user.click(within(modal).getByRole('button', { name: /创建并进入会话/i }));
    await waitFor(() => {
      expect(createSession).toHaveBeenCalledWith(
        expect.objectContaining({
          workspacePath: 'C:\\Projects\\PickedRepo',
          mode: 'auto',
        }),
      );
    });
  });

  it('groups sessions into 3-level tree (Workspace -> Profile -> Sessions), deduplicates UI entries, and puts close/delete under session menu', async () => {
    const user = userEvent.setup();
    const pReq = makeProfile({ id: 'requirements', name: '需求分析' });
    const pPlan = makeProfile({ id: 'planning', name: '计划撰写' });
    const pUnused = makeProfile({ id: 'unused', name: '未使用 Profile' });

    const s1 = makeSession({
      id: 'sess-req-1',
      profileId: 'requirements',
      workspacePath: 'C:\\Programs\\dumb-coding',
      title: '梳理隔离工作台需求',
      updatedAt: '2026-12-07T10:00:00.000Z',
    });
    const s2 = makeSession({
      id: 'sess-plan-1',
      profileId: 'planning',
      workspacePath: 'C:\\Programs\\dumb-coding',
      title: '编写实施计划',
      updatedAt: '2026-12-07T11:00:00.000Z',
    });

    const closeSession = vi.fn(async (id: string) => makeSession({ id, status: 'closed' }));
    const deleteSession = vi.fn(async () => {});
    const createSession = vi.fn(async (input) =>
      makeSession({
        id: `sess-quick-${Math.random().toString(36).slice(2, 6)}`,
        profileId: input.profileId,
        workspacePath: input.workspacePath,
        mode: input.mode,
      }),
    );

    const client = makeMockClient({
      listProfiles: vi.fn(async () => [pReq, pPlan, pUnused]),
      listSessions: vi.fn(async () => [s1, s2]),
      getSessionMessages: vi.fn(async (id: string) => ({
        session: id === 'sess-req-1' ? s1 : s2,
        events: [],
        approvals: [],
      })),
      createSession,
      closeSession,
      deleteSession,
    });

    const store = createWorkbenchStore(client);
    render(<App store={store} />);

    // 1. Only one "dumb-coding" workspace folder in tree, with two profile subfolders inside
    const tree = await screen.findByTestId('sessions-tree');
    const wsFolders = within(tree).getAllByTestId('ws-folder-dumb-coding');
    expect(wsFolders).toHaveLength(1);

    const wsFolder = wsFolders[0]!;
    expect(within(wsFolder).getByTestId('profile-folder-dumb-coding-requirements')).toBeInTheDocument();
    expect(within(wsFolder).getByTestId('profile-folder-dumb-coding-planning')).toBeInTheDocument();
    expect(within(wsFolder).queryByText('未使用 Profile')).not.toBeInTheDocument();

    // Session items show clean title without repeating full workspacePath
    const sessBtn1 = within(wsFolder).getByRole('button', { name: /梳理隔离工作台需求/i });
    expect(sessBtn1.textContent).not.toContain('C:\\Programs\\dumb-coding');

    // UI deduplication: only ONE "Profile 设置" icon button globally, no "管理 Profiles" or sidebar "待审批队列"
    const settingsBtns = screen.getAllByRole('button', { name: 'Profile 设置' });
    expect(settingsBtns).toHaveLength(1);
    expect(settingsBtns[0]!.textContent).toBe('');
    expect(screen.queryByRole('button', { name: '管理 Profiles' })).not.toBeInTheDocument();
    expect(screen.queryByText('待审批队列')).not.toBeInTheDocument();

    // Collapse & expand workspace folder
    const wsToggle = within(wsFolder).getByRole('button', { name: 'dumb-coding' });
    expect(wsToggle).toHaveAttribute('aria-expanded', 'true');
    await user.click(wsToggle);
    expect(wsToggle).toHaveAttribute('aria-expanded', 'false');
    expect(within(wsFolder).queryByRole('button', { name: /梳理隔离工作台需求/i })).not.toBeInTheDocument();
    await user.click(wsToggle);
    expect(wsToggle).toHaveAttribute('aria-expanded', 'true');

    // Direct session creation from Workspace folder '+' button (no modal!)
    const wsQuickBtn = within(wsFolder).getByRole('button', {
      name: '在 dumb-coding 新建会话',
    });
    await user.click(wsQuickBtn);
    await waitFor(() => {
      expect(createSession).toHaveBeenCalledWith(
        expect.objectContaining({
          workspacePath: 'C:\\Programs\\dumb-coding',
          profileId: 'planning',
          mode: 'auto',
          source: 'web',
        }),
      );
    });
    expect(screen.queryByRole('dialog', { name: /新建隔离会话/i })).not.toBeInTheDocument();

    // Direct session creation from Profile subfolder '+' button (no modal!)
    const profQuickBtn = within(wsFolder).getByRole('button', {
      name: '在 dumb-coding 使用 需求分析 新建会话',
    });
    await user.click(profQuickBtn);
    await waitFor(() => {
      expect(createSession).toHaveBeenCalledWith(
        expect.objectContaining({
          workspacePath: 'C:\\Programs\\dumb-coding',
          profileId: 'requirements',
          mode: 'auto',
          source: 'web',
        }),
      );
    });
    expect(screen.queryByRole('dialog', { name: /新建隔离会话/i })).not.toBeInTheDocument();

    // Select session -> ChatHeader has single overflow menu for close/delete and no duplicate Profile 设置
    await user.click(within(wsFolder).getByRole('button', { name: /编写实施计划/i }));
    expect(screen.getAllByRole('button', { name: 'Profile 设置' })).toHaveLength(1);

    const actionsBtn = await screen.findByRole('button', { name: '会话操作' });
    await user.click(actionsBtn);
    await user.click(await screen.findByRole('menuitem', { name: '软关闭会话' }));
    await waitFor(() => {
      expect(closeSession).toHaveBeenCalledWith('sess-plan-1', undefined);
    });

    await user.click(actionsBtn);
    await user.click(await screen.findByRole('menuitem', { name: '删除会话' }));
    await waitFor(() => {
      expect(deleteSession).toHaveBeenCalledWith('sess-plan-1', undefined);
    });
  });

  it('supports Add Context menu (Files/Folder/@ Mentions// Actions), slash command autocomplete with available_commands_update, and image upload + rendering', async () => {
    const user = userEvent.setup();
    let emitSessionEvent: ((ev: NormalizedSessionEvent) => void) | undefined;
    const sess = makeSession({ id: 'sess-rich', title: '富上下文会话', status: 'idle' });

    const listSessionContextFiles = vi.fn(async (_sid: string, opts?: { kind?: string; query?: string }) => {
      const all: WorkspaceContextEntry[] = [
        {
          path: 'C:\\repo\\demo\\src\\App.tsx',
          relativePath: 'src/App.tsx',
          name: 'App.tsx',
          kind: 'file',
        },
        {
          path: 'C:\\repo\\demo\\src\\components',
          relativePath: 'src/components',
          name: 'components',
          kind: 'directory',
        },
      ];
      return all.filter((e) => {
        if (opts?.kind && opts.kind !== 'all' && e.kind !== opts.kind) return false;
        if (opts?.query && !e.relativePath.toLowerCase().includes(opts.query.toLowerCase())) return false;
        return true;
      });
    });

    const listSessionCommands = vi.fn(async (): Promise<SlashCommandItem[]> => [
      {
        name: 'ask-spec',
        description: '需求对齐与规格锁定',
        source: 'workspace',
        sourceLabel: 'Workspace',
      },
    ]);

    const sendPrompt = vi.fn(async () => ({ turnId: 't-img', status: 'running' }));

    const client = makeMockClient({
      listSessions: vi.fn(async () => [sess]),
      getSessionMessages: vi.fn(async () => ({
        session: sess,
        events: [],
        approvals: [],
      })),
      listSessionContextFiles,
      listSessionCommands,
      sendPrompt,
      openSessionEventStream: vi.fn((_sid, handlers) => {
        emitSessionEvent = handlers.onEvent;
        return { close: vi.fn() };
      }),
    });

    const store = createWorkbenchStore(client);
    vi.stubGlobal('EventSource', vi.fn());
    render(<App store={store} />);

    await user.click(await screen.findByRole('button', { name: /富上下文会话/i }));
    await waitFor(() => {
      expect(emitSessionEvent).toBeDefined();
    });

    // Push runtime available_commands_update
    emitSessionEvent!({
      seq: 1,
      sessionId: 'sess-rich',
      eventType: 'available_commands_update',
      payload: {
        sessionUpdate: 'available_commands_update',
        availableCommands: [
          { name: 'compact', description: '压缩当前对话上下文' },
        ],
      },
      createdAt: '2026-12-07T00:00:01.000Z',
    });

    // 1. Open Add Context (+) menu and verify 5 items
    const addCtxBtn = await screen.findByTestId('add-context-trigger');
    await user.click(addCtxBtn);
    const menu = await screen.findByTestId('add-context-menu');
    expect(within(menu).getByRole('menuitem', { name: /Files/i })).toBeInTheDocument();
    expect(within(menu).getByRole('menuitem', { name: /Folder/i })).toBeInTheDocument();
    expect(within(menu).getByRole('menuitem', { name: /Image/i })).toBeInTheDocument();
    expect(within(menu).getByRole('menuitem', { name: /@ Mentions/i })).toBeInTheDocument();
    expect(within(menu).getByRole('menuitem', { name: /\/ Actions/i })).toBeInTheDocument();

    // Pick a file from Files view
    await user.click(within(menu).getByRole('menuitem', { name: /Files/i }));
    const fileItem = await within(screen.getByTestId('add-context-menu')).findByRole('button', {
      name: /App\.tsx/i,
    });
    await user.click(fileItem);

    const textarea = screen.getByPlaceholderText(/Ask anything/i) as HTMLTextAreaElement;
    expect(textarea.value).toContain('@src/App.tsx ');

    // 2. Trigger / Actions via Add Context -> pops up SlashAutocomplete with ask-spec & compact
    await user.click(addCtxBtn);
    await user.click(within(screen.getByTestId('add-context-menu')).getByRole('menuitem', { name: /\/ Actions/i }));

    const slashBox = await screen.findByTestId('slash-autocomplete');
    expect(within(slashBox).getByText('/ask-spec')).toBeInTheDocument();
    expect(within(slashBox).getByText('/compact')).toBeInTheDocument();

    // Keyboard select second option (/compact) with ArrowDown + Enter
    fireEvent.keyDown(textarea, { key: 'ArrowDown' });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    await waitFor(() => {
      expect(textarea.value).toContain('/compact ');
    });

    // 3. Upload local PNG image -> preview renders -> sendPrompt receives base64 image
    const fileInput = screen.getByTestId('image-upload-input') as HTMLInputElement;
    const pngFile = new File([new Uint8Array([137, 80, 78, 71])], 'diagram.png', {
      type: 'image/png',
    });
    await user.upload(fileInput, pngFile);

    const previews = await screen.findByTestId('composer-image-previews');
    expect(within(previews).getByAltText('diagram.png')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => {
      expect(sendPrompt).toHaveBeenCalledWith(
        'sess-rich',
        expect.objectContaining({
          text: expect.stringContaining('/compact'),
          images: [
            expect.objectContaining({
              mimeType: 'image/png',
              name: 'diagram.png',
              data: expect.any(String),
            }),
          ],
        }),
      );
    });

    // 4. MessageStream renders user_message image thumbnail
    emitSessionEvent!({
      seq: 2,
      sessionId: 'sess-rich',
      eventType: 'user_message',
      payload: {
        text: '请检查附图',
        images: [{ mimeType: 'image/png', data: 'iVBORw0KGgo=', name: 'diagram.png' }],
      },
      createdAt: '2026-12-07T00:00:02.000Z',
    });

    const stream = screen.getByTestId('message-stream');
    expect(await within(stream).findByAltText('diagram.png')).toBeInTheDocument();
  });

  it('renders Antigravity particle welcome with single start button, picks directory directly, and switches bot in top-left header', async () => {
    const user = userEvent.setup();
    const devProfile = makeProfile({ id: 'dev', name: '开发 Bot' });
    const qaProfile = makeProfile({ id: 'qa', name: '审核 Bot' });

    const pickDirectory = vi
      .fn()
      .mockResolvedValueOnce({ path: null, cancelled: true })
      .mockResolvedValueOnce({ path: 'C:\\repo\\alpha', cancelled: false });

    const createSession = vi.fn(async (input) =>
      makeSession({
        id: 'sess-welcome',
        profileId: input.profileId,
        workspacePath: input.workspacePath,
        title: 'alpha',
        mode: input.mode ?? 'auto',
      }),
    );
    const switchSessionProfile = vi.fn(async (id: string, profileId: string) =>
      makeSession({
        id,
        profileId,
        workspacePath: 'C:\\repo\\alpha',
        title: 'alpha',
      }),
    );

    const client = makeMockClient({
      listProfiles: vi.fn(async () => [devProfile, qaProfile]),
      listSessions: vi.fn(async () => []),
      pickDirectory,
      createSession,
      switchSessionProfile,
    });

    const store = createWorkbenchStore(client);
    render(<App store={store} />);

    // Welcome screen renders particle canvas and ONLY one button ("开始新对话")
    const welcome = await screen.findByTestId('antigravity-welcome');
    expect(welcome.querySelector('canvas')).toBeInTheDocument();
    const welcomeButtons = within(welcome).getAllByRole('button');
    expect(welcomeButtons).toHaveLength(1);
    expect(welcomeButtons[0]).toHaveTextContent('开始新对话');

    // First click: user cancels directory picker -> no session created, no modal opened
    await user.click(welcomeButtons[0]!);
    await waitFor(() => {
      expect(pickDirectory).toHaveBeenCalledTimes(1);
    });
    expect(createSession).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog', { name: /新建隔离会话/i })).not.toBeInTheDocument();

    // Second click: user picks folder -> creates session directly and enters chat with top-left bot selector
    await user.click(welcomeButtons[0]!);
    await waitFor(() => {
      expect(createSession).toHaveBeenCalledWith(
        expect.objectContaining({
          profileId: 'dev',
          workspacePath: 'C:\\repo\\alpha',
          mode: 'auto',
          source: 'web',
        }),
      );
    });
    expect(screen.queryByRole('dialog', { name: /新建隔离会话/i })).not.toBeInTheDocument();

    // Top-left header now displays the folder and bot selector; switching bot works in-place
    const profileTrigger = await screen.findByRole('combobox', { name: 'Profile' });
    await user.click(profileTrigger);
    const qaOption = await screen.findByRole('option', { name: /审核 Bot/i });
    await user.click(qaOption);

    await waitFor(() => {
      expect(switchSessionProfile).toHaveBeenCalledWith('sess-welcome', 'qa');
    });
  });

  it('opens WorkspacePickerModal directly without calling pickDirectory when boot-time directoryPickerMode is browse', async () => {
    const user = userEvent.setup();
    const devProfile = makeProfile({ id: 'dev', name: '开发 Bot' });

    const pickDirectory = vi.fn(async () => ({ path: null, cancelled: true }));
    const listFs = vi.fn(async () => ({
      currentPath: 'C:\\Projects',
      parentPath: 'C:\\',
      entries: [
        { name: 'anything-agy', path: 'C:\\Projects\\anything-agy', isDirectory: true as const },
      ],
    }));

    const client = makeMockClient({
      getHealth: vi.fn(async () => ({
        status: 'ok' as const,
        agyVersion: '1.5.25',
        authRequired: false,
        directoryPickerMode: 'browse' as const,
      })),
      listProfiles: vi.fn(async () => [devProfile]),
      listSessions: vi.fn(async () => []),
      pickDirectory,
      listFs,
    });

    const store = createWorkbenchStore(client);
    render(<App store={store} />);

    const welcome = await screen.findByTestId('antigravity-welcome');
    await user.click(within(welcome).getByRole('button', { name: '开始新对话' }));

    // Directly enters in-app directory browser modal with zero native picker calls and hides OS picker buttons
    const modal = await screen.findByRole('dialog', { name: /新建隔离会话/i });
    expect(pickDirectory).not.toHaveBeenCalled();
    expect(within(modal).queryByRole('button', { name: /选择文件夹/i })).not.toBeInTheDocument();
    expect(await within(modal).findByRole('button', { name: 'anything-agy' })).toBeInTheDocument();
  });
});
