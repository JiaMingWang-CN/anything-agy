import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Copy,
  Download,
  FileText,
  FolderOpen,
  KeyRound,
  Plug,
  Plus,
  Puzzle,
  RefreshCw,
  RotateCw,
  Search,
  Shield,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  X,
} from 'lucide-react';
import type {
  AgentMode,
  ApprovalPolicy,
  AuthMode,
  PluginSummary,
  ProfileSettingsPatch,
  ProfileView,
  PutMcpInput,
  ThoughtLevel,
  ToolPermission,
} from '@anything-agy/protocol';
import type { HostPluginInfo } from '../api/client';
import { useWorkbenchClient, useWorkbenchStore } from '../store/workbench-store';
import { CustomRadioGroup } from './ui/CustomRadioGroup';
import { CustomSelect } from './ui/CustomSelect';
import { CustomSwitch } from './ui/CustomSwitch';

type SettingsTab = 'overview' | 'rules' | 'plugins' | 'mcp' | 'auth';

interface ProfileSettingsDrawerProps {
  open: boolean;
  profileId: string | null;
  onClose: () => void;
  onSelectProfile?: (profileId: string) => void;
}

interface SettingsTabMeta {
  id: SettingsTab;
  label: string;
  subtitle: string;
  keywords: string;
  icon: ReactNode;
}

const APPROVAL_POLICY_OPTIONS = [
  { value: 'interactive', label: '交互审批 (interactive)' },
  { value: 'auto_deny', label: '自动拒绝 (auto_deny)' },
  { value: 'auto_allow', label: '自动允许单次 (auto_allow)' },
];

const AGENT_MODE_OPTIONS = [
  { value: '', label: '（未指定）' },
  { value: 'auto', label: 'Turbo (auto)' },
  { value: 'default', label: 'default' },
  { value: 'accept-edits', label: 'accept-edits' },
  { value: 'plan', label: 'plan' },
];

const TOOL_PERMISSION_OPTIONS = [
  { value: 'request-review', label: 'request-review' },
  { value: 'proceed-in-sandbox', label: 'proceed-in-sandbox' },
  { value: 'always-proceed', label: 'always-proceed' },
  { value: 'strict', label: 'strict' },
];

const AUTH_MODE_OPTIONS = [
  {
    value: 'oauth',
    label: 'OAuth（复用本机 Google 登录态）',
    description: '直接使用 OS 凭据库中已登录的 Google 账号订阅额度',
  },
  {
    value: 'gemini_api_key',
    label: 'GEMINI_API_KEY（Profile 独立覆盖）',
    description: '仅注入当前 Profile 的 ACP 子进程环境变量，不回显明文',
  },
];

const SETTINGS_TABS: SettingsTabMeta[] = [
  {
    id: 'overview',
    label: '概览与模型默认',
    subtitle: '管理基础信息、默认模型与思考等级、运行时生命周期与克隆删除。',
    keywords: '概览 模型 思考 默认 审批 运行时 重启 克隆 删除 profile model thought',
    icon: <SlidersHorizontal className="h-4 w-4 shrink-0" />,
  },
  {
    id: 'rules',
    label: '规则（AGENTS.md）',
    subtitle: '配置当前隔离 Profile 独占的系统指令与项目行为规范。',
    keywords: '规则 agents.md 指令 提示词 prompt rules',
    icon: <FileText className="h-4 w-4 shrink-0" />,
  },
  {
    id: 'plugins',
    label: '插件管理',
    subtitle: '管理已安装插件、从宿主纯代码克隆插件或隔离安装外部插件。',
    keywords: '插件 克隆 卸载 启用 禁用 记忆 purgedata plugins',
    icon: <Puzzle className="h-4 w-4 shrink-0" />,
  },
  {
    id: 'mcp',
    label: 'MCP 配置',
    subtitle: '编辑并校验当前 Profile 独占的 mcp_config.json 服务定义。',
    keywords: 'mcp mcp_config json 服务 工具 server',
    icon: <Plug className="h-4 w-4 shrink-0" />,
  },
  {
    id: 'auth',
    label: '权限与认证',
    subtitle: '配置工具与终端沙箱权限，以及 OAuth 或独立 API Key 凭据。',
    keywords: '权限 认证 沙箱 密钥 api key oauth toolpermission agentmode sandbox',
    icon: <ShieldCheck className="h-4 w-4 shrink-0" />,
  },
];

function getRuntimeStatusMeta(status?: ProfileView['runtimeStatus']): {
  label: string;
  dotClass: string;
  badgeClass: string;
} {
  if (status === 'running') {
    return {
      label: '运行中',
      dotClass: 'bg-emerald-500',
      badgeClass: 'border-[#A7F3D0] bg-[#ECFDF5] text-[#047857]',
    };
  }
  if (status === 'restart_pending') {
    return {
      label: '待重启生效',
      dotClass: 'bg-amber-500 animate-pulse',
      badgeClass: 'border-[#FDE68A] bg-[#FFFBEB] text-[#B45309]',
    };
  }
  return {
    label: '已停止',
    dotClass: 'bg-[#D1D5DB]',
    badgeClass: 'border-[#E5E7EB] bg-[#F3F4F6] text-[#6B7280]',
  };
}

function validateMcpJson(
  raw: string,
): { valid: true; value: PutMcpInput } | { valid: false; error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return {
      valid: false,
      error: `JSON 语法错误：${err instanceof Error ? err.message : '解析失败'}`,
    };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { valid: false, error: 'JSON 语法错误：根节点必须为 JSON 对象' };
  }
  const obj = parsed as Record<string, unknown>;
  if (
    typeof obj.mcpServers !== 'object' ||
    obj.mcpServers === null ||
    Array.isArray(obj.mcpServers)
  ) {
    return { valid: false, error: 'JSON 语法错误：必须包含 mcpServers 对象字段' };
  }
  return { valid: true, value: obj as PutMcpInput };
}

export function ProfileSettingsDrawer({
  open,
  profileId,
  onClose,
  onSelectProfile,
}: ProfileSettingsDrawerProps) {
  const client = useWorkbenchClient();
  const supportsNativePicker = useWorkbenchStore(
    (s) => (s.health?.directoryPickerMode ?? 'native') === 'native',
  );
  const profiles = useWorkbenchStore((s) => s.profiles);
  const modelsByProfile = useWorkbenchStore((s) => s.modelsByProfile);
  const modelsErrorByProfile = useWorkbenchStore((s) => s.modelsErrorByProfile);
  const fetchProfiles = useWorkbenchStore((s) => s.fetchProfiles);
  const createProfile = useWorkbenchStore((s) => s.createProfile);
  const updateProfile = useWorkbenchStore((s) => s.updateProfile);
  const cloneProfile = useWorkbenchStore((s) => s.cloneProfile);
  const deleteProfile = useWorkbenchStore((s) => s.deleteProfile);
  const restartProfile = useWorkbenchStore((s) => s.restartProfile);
  const fetchModels = useWorkbenchStore((s) => s.fetchModels);

  const resolvedProfileId = profileId ?? profiles[0]?.id ?? null;
  const profile = profiles.find((p) => p.id === resolvedProfileId) ?? null;

  const [activeTab, setActiveTab] = useState<SettingsTab>('overview');
  const [searchQuery, setSearchQuery] = useState('');
  const [notice, setNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  // Create Profile form inside drawer
  const [creatingProfile, setCreatingProfile] = useState(false);
  const [newProfileId, setNewProfileId] = useState('');
  const [newProfileName, setNewProfileName] = useState('');
  const [newProfileDesc, setNewProfileDesc] = useState('');
  const [newProfilePolicy, setNewProfilePolicy] = useState<ApprovalPolicy>('interactive');
  const [creatingBusy, setCreatingBusy] = useState(false);

  // Tab 1: Overview
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [defaultApprovalPolicy, setDefaultApprovalPolicy] = useState<ApprovalPolicy>('interactive');
  const [includeDefaultCustomizations, setIncludeDefaultCustomizations] = useState(true);
  const [defaultModelId, setDefaultModelId] = useState('');
  const [defaultThoughtLevel, setDefaultThoughtLevel] = useState('');
  const [cloneId, setCloneId] = useState('');
  const [cloneName, setCloneName] = useState('');
  const [cloneIncludePluginData, setCloneIncludePluginData] = useState(false);
  const [forceDelete, setForceDelete] = useState(false);

  // Tab 2: Rules
  const [rulesContent, setRulesContent] = useState('');
  const [rulesLoading, setRulesLoading] = useState(false);

  // Tab 3: Plugins
  const [profilePlugins, setProfilePlugins] = useState<PluginSummary[]>([]);
  const [hostPlugins, setHostPlugins] = useState<HostPluginInfo[]>([]);
  const [purgeDataOnUninstall, setPurgeDataOnUninstall] = useState(false);
  const [installTarget, setInstallTarget] = useState('');
  const [installOverwrite, setInstallOverwrite] = useState(false);
  const [pluginsBusy, setPluginsBusy] = useState(false);

  // Tab 4: MCP
  const [mcpText, setMcpText] = useState('{\n  "mcpServers": {}\n}');

  // Tab 5: Permissions & Auth
  const [agentMode, setAgentMode] = useState<AgentMode>('auto');
  const [toolPermission, setToolPermission] = useState<ToolPermission>('always-proceed');
  const [enableTerminalSandbox, setEnableTerminalSandbox] = useState(true);
  const [allowNonWorkspaceAccess, setAllowNonWorkspaceAccess] = useState(true);
  const [authMode, setAuthMode] = useState<AuthMode>('oauth');
  const [apiKeyInput, setApiKeyInput] = useState('');

  useEffect(() => {
    if (!open) {
      setCreatingProfile(false);
      return;
    }
    if (!profile) {
      setCreatingProfile(true);
    }
  }, [open, profile]);

  useEffect(() => {
    if (!open || !resolvedProfileId || !profile) return;
    setNotice(null);
    setName(profile.name);
    setDescription(profile.description);
    setDefaultApprovalPolicy(profile.defaultApprovalPolicy);
    setIncludeDefaultCustomizations(profile.includeDefaultCustomizations);
    setDefaultModelId(profile.defaultModelId ?? '');
    setDefaultThoughtLevel(profile.defaultThoughtLevel ?? '');
    setAuthMode(profile.authMode);
    setApiKeyInput('');
    setCloneId(`${profile.id}-copy`);
    setCloneName(`${profile.name} 副本`);

    void fetchModels(resolvedProfileId);
  }, [open, resolvedProfileId]);

  useEffect(() => {
    if (!profile) return;
    setAuthMode(profile.authMode);
  }, [profile?.authMode, profile?.hasApiKey]);

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open, onClose]);

  useEffect(() => {
    if (!open || !resolvedProfileId || creatingProfile) return;
    let cancelled = false;

    if (activeTab === 'rules') {
      setRulesLoading(true);
      void client
        .getRules(resolvedProfileId)
        .then((content) => {
          if (!cancelled) setRulesContent(content);
        })
        .catch((err) => {
          if (!cancelled) setNotice({ kind: 'err', text: String(err) });
        })
        .finally(() => {
          if (!cancelled) setRulesLoading(false);
        });
    } else if (activeTab === 'plugins') {
      setPluginsBusy(true);
      void Promise.all([client.listProfilePlugins(resolvedProfileId), client.listHostPlugins()])
        .then(([installed, host]) => {
          if (!cancelled) {
            setProfilePlugins(installed);
            setHostPlugins(host);
          }
        })
        .catch((err) => {
          if (!cancelled) setNotice({ kind: 'err', text: String(err) });
        })
        .finally(() => {
          if (!cancelled) setPluginsBusy(false);
        });
    } else if (activeTab === 'mcp') {
      void client
        .getMcpConfig(resolvedProfileId)
        .then((cfg) => {
          if (!cancelled) setMcpText(JSON.stringify(cfg, null, 2));
        })
        .catch((err) => {
          if (!cancelled) setNotice({ kind: 'err', text: String(err) });
        });
    } else if (activeTab === 'auth') {
      void client
        .getSettings(resolvedProfileId)
        .then((settings) => {
          if (cancelled) return;
          setAgentMode((typeof settings.agentMode === 'string' ? settings.agentMode : 'auto') as AgentMode);
          setToolPermission(
            (typeof settings.toolPermission === 'string'
              ? settings.toolPermission
              : 'always-proceed') as ToolPermission,
          );
          setEnableTerminalSandbox(settings.enableTerminalSandbox !== false);
          setAllowNonWorkspaceAccess(settings.allowNonWorkspaceAccess !== false);
        })
        .catch((err) => {
          if (!cancelled) setNotice({ kind: 'err', text: String(err) });
        });
    }

    return () => {
      cancelled = true;
    };
  }, [open, activeTab, resolvedProfileId, creatingProfile, client]);

  const mcpValidation = useMemo(() => validateMcpJson(mcpText), [mcpText]);

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const filteredTabs = useMemo(() => {
    if (!normalizedQuery) return SETTINGS_TABS;
    return SETTINGS_TABS.filter((tab) => {
      const haystack = `${tab.label} ${tab.subtitle} ${tab.keywords}`.toLowerCase();
      return haystack.includes(normalizedQuery);
    });
  }, [normalizedQuery]);

  const filteredProfiles = useMemo(() => {
    if (!normalizedQuery) return profiles;
    return profiles.filter((p) =>
      `${p.name} ${p.id}`.toLowerCase().includes(normalizedQuery),
    );
  }, [profiles, normalizedQuery]);

  if (!open) {
    return null;
  }

  const showCreateView = creatingProfile || !profile;
  const activeProfileId = profile?.id ?? '';
  const activeTabMeta = SETTINGS_TABS.find((t) => t.id === activeTab) ?? SETTINGS_TABS[0]!;
  const runtimeMeta = getRuntimeStatusMeta(profile?.runtimeStatus);

  const discovery = activeProfileId ? modelsByProfile[activeProfileId] : undefined;
  const modelsError = activeProfileId ? modelsErrorByProfile[activeProfileId] : undefined;
  const modelConfigOpt = discovery?.configOptions.find((c) => c.id === 'model');
  const thoughtConfigOpt = discovery?.configOptions.find((c) => c.id === 'thought_level');

  const modelChoices =
    modelConfigOpt && modelConfigOpt.options.length > 0
      ? modelConfigOpt.options
      : (discovery?.models ?? []).map((m) => ({ value: m.modelId, name: m.name }));

  const thoughtChoices = thoughtConfigOpt?.options ?? [];
  const shouldFallbackModelInput = Boolean(modelsError) || modelChoices.length === 0;
  const shouldFallbackThoughtInput = Boolean(modelsError) || thoughtChoices.length === 0;

  const modelSelectOptions = [
    { value: '', label: '（跟随系统默认）' },
    ...modelChoices.map((opt) => ({ value: opt.value, label: `${opt.name} (${opt.value})` })),
  ];
  const thoughtSelectOptions = [
    { value: '', label: '（跟随系统默认）' },
    ...thoughtChoices.map((opt) => ({ value: opt.value, label: opt.name })),
  ];

  const handleCreateProfileSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setNotice(null);
    setCreatingBusy(true);
    try {
      const created = await createProfile({
        id: newProfileId.trim(),
        name: newProfileName.trim(),
        description: newProfileDesc.trim(),
        defaultApprovalPolicy: newProfilePolicy,
      });
      setNewProfileId('');
      setNewProfileName('');
      setNewProfileDesc('');
      setCreatingProfile(false);
      setActiveTab('overview');
      onSelectProfile?.(created.id);
      setNotice({ kind: 'ok', text: `已创建 Profile：${created.name}` });
    } catch (err) {
      setNotice({ kind: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setCreatingBusy(false);
    }
  };

  const handleSaveOverview = async (e: FormEvent) => {
    e.preventDefault();
    if (!activeProfileId) return;
    setNotice(null);
    try {
      const trimmedModel = defaultModelId.trim();
      const trimmedThought = defaultThoughtLevel.trim();
      await updateProfile(activeProfileId, {
        name: name.trim(),
        description,
        defaultApprovalPolicy,
        includeDefaultCustomizations,
        defaultModelId: trimmedModel ? trimmedModel : null,
        defaultThoughtLevel: trimmedThought ? (trimmedThought as ThoughtLevel) : null,
      });
      setNotice({ kind: 'ok', text: '概览配置已保存' });
    } catch (err) {
      setNotice({ kind: 'err', text: err instanceof Error ? err.message : String(err) });
    }
  };

  const handleRestartRuntime = async () => {
    if (!activeProfileId) return;
    setNotice(null);
    try {
      await restartProfile(activeProfileId);
      setNotice({ kind: 'ok', text: '运行时进程已重启' });
    } catch (err) {
      setNotice({ kind: 'err', text: err instanceof Error ? err.message : String(err) });
    }
  };

  const handleCloneProfile = async (e: FormEvent) => {
    e.preventDefault();
    if (!activeProfileId) return;
    setNotice(null);
    try {
      await cloneProfile(activeProfileId, {
        newId: cloneId.trim(),
        name: cloneName.trim(),
        includePluginData: cloneIncludePluginData,
      });
      setNotice({ kind: 'ok', text: `已克隆新 Profile：${cloneId.trim()}` });
    } catch (err) {
      setNotice({ kind: 'err', text: err instanceof Error ? err.message : String(err) });
    }
  };

  const handleDeleteProfile = async () => {
    if (!activeProfileId) return;
    setNotice(null);
    try {
      await deleteProfile(activeProfileId, { force: forceDelete });
      onClose();
    } catch (err) {
      setNotice({ kind: 'err', text: err instanceof Error ? err.message : String(err) });
    }
  };

  const handleSaveRules = async (e: FormEvent) => {
    e.preventDefault();
    if (!activeProfileId) return;
    setNotice(null);
    try {
      await client.putRules(activeProfileId, rulesContent);
      await fetchProfiles();
      setNotice({ kind: 'ok', text: 'AGENTS.md 已保存' });
    } catch (err) {
      setNotice({ kind: 'err', text: err instanceof Error ? err.message : String(err) });
    }
  };

  const refreshPlugins = async () => {
    if (!activeProfileId) return;
    const [installed, host] = await Promise.all([
      client.listProfilePlugins(activeProfileId),
      client.listHostPlugins(),
    ]);
    setProfilePlugins(installed);
    setHostPlugins(host);
    await fetchProfiles();
  };

  const handleTogglePlugin = async (plugin: PluginSummary) => {
    if (!activeProfileId) return;
    setNotice(null);
    setPluginsBusy(true);
    try {
      await client.togglePlugin(activeProfileId, plugin.name, !plugin.enabled);
      await refreshPlugins();
    } catch (err) {
      setNotice({ kind: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setPluginsBusy(false);
    }
  };

  const handleUninstallPlugin = async (pluginName: string) => {
    if (!activeProfileId) return;
    setNotice(null);
    setPluginsBusy(true);
    try {
      await client.uninstallPlugin(activeProfileId, pluginName, { purgeData: purgeDataOnUninstall });
      await refreshPlugins();
      setNotice({ kind: 'ok', text: `已卸载插件 ${pluginName}` });
    } catch (err) {
      setNotice({ kind: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setPluginsBusy(false);
    }
  };

  const handleCloneHostPlugin = async (hostPlugin: HostPluginInfo) => {
    if (!activeProfileId) return;
    setNotice(null);
    setPluginsBusy(true);
    try {
      await client.clonePluginFromHost(activeProfileId, { pluginName: hostPlugin.id });
      await refreshPlugins();
      setNotice({ kind: 'ok', text: `已从宿主克隆 ${hostPlugin.displayName ?? hostPlugin.name}` });
    } catch (err) {
      setNotice({ kind: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setPluginsBusy(false);
    }
  };

  const handleInstallPlugin = async (e: FormEvent) => {
    e.preventDefault();
    if (!activeProfileId || !installTarget.trim()) return;
    setNotice(null);
    setPluginsBusy(true);
    try {
      const res = await client.installPlugin(activeProfileId, {
        target: installTarget.trim(),
        overwrite: installOverwrite,
      });
      setInstallTarget('');
      await refreshPlugins();
      setNotice({
        kind: 'ok',
        text: `已隔离安装 ${res.installed.length} 个插件`,
      });
    } catch (err) {
      setNotice({ kind: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setPluginsBusy(false);
    }
  };

  const handlePickPluginDirectory = async () => {
    setNotice(null);
    try {
      const res = await client.pickDirectory({
        initialPath: installTarget.trim() || undefined,
        title: '选择本地插件目录',
      });
      if (!res.cancelled && res.path) {
        setInstallTarget(res.path);
      }
    } catch (err) {
      setNotice({ kind: 'err', text: err instanceof Error ? err.message : String(err) });
    }
  };

  const handleSaveMcp = async (e: FormEvent) => {
    e.preventDefault();
    if (!activeProfileId || !mcpValidation.valid) return;
    setNotice(null);
    try {
      await client.putMcpConfig(activeProfileId, mcpValidation.value);
      await fetchProfiles();
      setNotice({ kind: 'ok', text: 'mcp_config.json 已保存' });
    } catch (err) {
      setNotice({ kind: 'err', text: err instanceof Error ? err.message : String(err) });
    }
  };

  const handleSavePermissions = async (e: FormEvent) => {
    e.preventDefault();
    if (!activeProfileId || !profile) return;
    setNotice(null);
    try {
      const patch: ProfileSettingsPatch = {
        agentMode,
        toolPermission,
        enableTerminalSandbox,
        allowNonWorkspaceAccess,
      };
      await client.putSettings(activeProfileId, patch);
      if (defaultApprovalPolicy !== profile.defaultApprovalPolicy) {
        await updateProfile(activeProfileId, { defaultApprovalPolicy });
      } else {
        await fetchProfiles();
      }
      setNotice({ kind: 'ok', text: '权限设置已保存' });
    } catch (err) {
      setNotice({ kind: 'err', text: err instanceof Error ? err.message : String(err) });
    }
  };

  const handleSaveAuth = async (e: FormEvent) => {
    e.preventDefault();
    if (!activeProfileId || !profile) return;
    setNotice(null);
    const trimmedKey = apiKeyInput.trim();
    if (authMode === 'gemini_api_key' && !profile.hasApiKey && !trimmedKey) {
      setNotice({ kind: 'err', text: '请先输入 API Key 再切换为 GEMINI_API_KEY 模式' });
      return;
    }
    try {
      await updateProfile(activeProfileId, {
        authMode,
        ...(authMode === 'gemini_api_key' && trimmedKey ? { apiKey: trimmedKey } : {}),
      });
      setApiKeyInput('');
      setNotice({ kind: 'ok', text: '认证方式已保存（密钥仅写不回显）' });
    } catch (err) {
      setNotice({ kind: 'err', text: err instanceof Error ? err.message : String(err) });
    }
  };

  const handleDeleteSecret = async () => {
    if (!activeProfileId) return;
    setNotice(null);
    try {
      await client.deleteSecret(activeProfileId);
      setApiKeyInput('');
      await fetchProfiles();
      setNotice({ kind: 'ok', text: '已删除密钥并回退为 OAuth 模式' });
    } catch (err) {
      setNotice({ kind: 'err', text: err instanceof Error ? err.message : String(err) });
    }
  };

  const profileInitial = profile
    ? (profile.name.trim()[0] ?? profile.id[0] ?? 'P').toUpperCase()
    : '+';

  return (
    <div
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className="fixed inset-0 z-40 flex items-center justify-center bg-[#111827]/30 p-3 backdrop-blur-xs sm:p-6"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Profile 设置"
        className="agy-popover flex h-[min(780px,88vh)] w-full max-w-[960px] overflow-hidden rounded-[22px] border border-[#E5E7EB] bg-white shadow-[0_24px_64px_rgba(15,23,42,0.16)]"
      >
        {/* Left Navigation Sidebar */}
        <aside className="flex w-[228px] shrink-0 flex-col border-r border-[#EAECEF] bg-[#F7F8FA]">
          {/* Search box */}
          <div className="p-3.5 pb-2.5">
            <div className="relative flex items-center">
              <Search className="pointer-events-none absolute left-3 h-3.5 w-3.5 text-[#9CA3AF]" />
              <input
                type="text"
                aria-label="搜索设置"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="搜索设置..."
                className="w-full rounded-full border border-[#E5E7EB] bg-white py-1.5 pr-7 pl-8 text-xs text-[#1F2328] placeholder:text-[#9CA3AF] focus:border-[#D1D5DB] focus:outline-none"
              />
              {searchQuery && (
                <button
                  type="button"
                  aria-label="清空搜索"
                  onClick={() => setSearchQuery('')}
                  className="absolute right-2 rounded-full p-0.5 text-[#9CA3AF] hover:text-[#374151]"
                >
                  <X className="h-3 w-3" />
                </button>
              )}
            </div>
          </div>

          {/* Nav items + Profiles list */}
          <div className="flex-1 space-y-5 overflow-y-auto px-2.5 py-2">
            <div>
              <div className="mb-1.5 px-2.5 text-[11px] font-medium text-[#6B7280]">
                Settings
              </div>
              <div
                role="tablist"
                aria-orientation="vertical"
                aria-label="Profile 配置分页"
                className="space-y-0.5"
              >
                {filteredTabs.length === 0 ? (
                  <div className="px-2.5 py-2 text-[11px] text-[#9CA3AF]">无匹配设置分类</div>
                ) : (
                  filteredTabs.map((t) => {
                    const active = activeTab === t.id;
                    return (
                      <button
                        key={t.id}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        onClick={() => {
                          setNotice(null);
                          setCreatingProfile(false);
                          setActiveTab(t.id);
                        }}
                        className={`flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[13px] transition ${
                          active
                            ? 'bg-[#E9ECF1]/90 font-medium text-[#111827]'
                            : 'text-[#4B5563] hover:bg-[#EFF1F4] hover:text-[#111827]'
                        }`}
                      >
                        <span className={active ? 'text-[#111827]' : 'text-[#6B7280]'}>
                          {t.icon}
                        </span>
                        <span className="truncate">{t.label}</span>
                      </button>
                    );
                  })
                )}
              </div>
            </div>

            <div>
              <div className="mb-1.5 flex items-center justify-between px-2.5">
                <span className="text-[11px] font-medium text-[#6B7280]">Profiles</span>
                <button
                  type="button"
                  onClick={() => {
                    setNotice(null);
                    setCreatingProfile(true);
                  }}
                  aria-label="新建 Profile"
                  className="inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-[#374151] transition hover:bg-[#EAECEF] hover:text-[#111827]"
                >
                  <Plus className="h-3 w-3" />
                  <span>新建</span>
                </button>
              </div>
              <div className="space-y-0.5">
                {filteredProfiles.length === 0 ? (
                  <div className="px-2.5 py-2 text-[11px] text-[#9CA3AF]">无匹配 Profile</div>
                ) : (
                  filteredProfiles.map((p) => {
                    const isCurrent = !showCreateView && p.id === activeProfileId;
                    const pRuntime = getRuntimeStatusMeta(p.runtimeStatus);
                    return (
                      <button
                        key={p.id}
                        type="button"
                        onClick={() => {
                          setNotice(null);
                          setCreatingProfile(false);
                          if (p.id !== activeProfileId) {
                            onSelectProfile?.(p.id);
                          }
                        }}
                        className={`flex w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-[13px] transition ${
                          isCurrent
                            ? 'bg-[#E9ECF1]/90 font-medium text-[#111827]'
                            : 'text-[#4B5563] hover:bg-[#EFF1F4] hover:text-[#111827]'
                        }`}
                      >
                        <span className={`h-2 w-2 shrink-0 rounded-full ${pRuntime.dotClass}`} />
                        <span className="min-w-0 flex-1 truncate">{p.name}</span>
                        <span className="shrink-0 font-mono text-[10px] text-[#9CA3AF]">
                          {p.id}
                        </span>
                      </button>
                    );
                  })
                )}
              </div>
            </div>
          </div>

          {/* Left footer: current profile identity card */}
          <div className="border-t border-[#EAECEF] p-3">
            <div className="flex items-center gap-2.5 rounded-xl px-1.5 py-1">
              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[#111827] text-xs font-semibold text-white">
                {profileInitial}
              </div>
              <div className="min-w-0 flex-1">
                {profile ? (
                  <>
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-xs font-semibold text-[#111827]">
                        {profile.name}
                      </span>
                      <span className="shrink-0 rounded bg-[#EAECEF] px-1 py-0.2 text-[10px] text-[#4B5563]">
                        rev {profile.configRevision}
                      </span>
                    </div>
                    <div
                      title={`~/.anything-agy/profiles/${profile.id}/`}
                      className="truncate font-mono text-[10px] text-[#6B7280]"
                    >
                      ~/.anything-agy/profiles/{profile.id}/
                    </div>
                  </>
                ) : (
                  <div className="text-xs font-medium text-[#6B7280]">创建新 Profile</div>
                )}
              </div>
            </div>
          </div>
        </aside>

        {/* Right Main Content */}
        <div className="flex min-w-0 flex-1 flex-col bg-white">
          {/* Header */}
          <div className="flex items-start justify-between gap-4 border-b border-[#F1F3F5] px-7 pt-6 pb-4">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-[20px] font-semibold tracking-tight text-[#111827]">
                  {showCreateView ? '新建隔离 Profile' : activeTabMeta.label}
                </h2>
                {!showCreateView && profile && (
                  <>
                    <span className="rounded-md bg-[#F3F4F6] px-2 py-0.5 font-mono text-[11px] text-[#4B5563]">
                      {profile.id}
                    </span>
                    <span className="rounded-md border border-[#E5E7EB] bg-white px-2 py-0.5 text-[11px] text-[#6B7280]">
                      rev {profile.configRevision}
                    </span>
                  </>
                )}
              </div>
              <p className="mt-1 text-[13px] text-[#6B7280]">
                {showCreateView
                  ? '创建独立隔离目录，默认启用 Turbo (auto) 模式与工作区外目录访问。'
                  : activeTabMeta.subtitle}
              </p>
            </div>

            <button
              type="button"
              onClick={onClose}
              aria-label="关闭设置弹窗"
              className="shrink-0 rounded-lg p-1.5 text-[#6B7280] transition hover:bg-[#F3F4F6] hover:text-[#111827]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          {/* Notice Banner */}
          {notice && (
            <div
              className={`mx-7 mt-3 flex items-center justify-between gap-2 rounded-xl border px-3.5 py-2 text-xs ${
                notice.kind === 'ok'
                  ? 'border-[#A7F3D0] bg-[#ECFDF5] text-[#047857]'
                  : 'border-[#FECACA] bg-[#FEF2F2] text-[#B91C1C]'
              }`}
            >
              <div className="flex items-center gap-2">
                {notice.kind === 'ok' ? (
                  <CheckCircle2 className="h-4 w-4 shrink-0" />
                ) : (
                  <AlertCircle className="h-4 w-4 shrink-0" />
                )}
                <span>{notice.text}</span>
              </div>
              <button
                type="button"
                aria-label="关闭提示"
                onClick={() => setNotice(null)}
                className="rounded p-0.5 opacity-70 hover:opacity-100"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          {/* Body */}
          <div className="flex-1 overflow-y-auto px-7 py-5 text-xs">
            {showCreateView ? (
              <form
                onSubmit={(e) => void handleCreateProfileSubmit(e)}
                className="space-y-4 rounded-2xl border border-[#EAECEF] bg-white p-5"
              >
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div>
                    <label
                      htmlFor="new-profile-id-input"
                      className="mb-1.5 block font-medium text-[#374151]"
                    >
                      Profile ID（英文/数字/连字符）
                    </label>
                    <input
                      id="new-profile-id-input"
                      type="text"
                      value={newProfileId}
                      onChange={(e) => setNewProfileId(e.target.value)}
                      placeholder="如 qa-bot"
                      required
                      className="w-full rounded-lg border border-[#E5E7EB] bg-[#F9FAFB] px-3 py-2 text-[#1F2328] placeholder:text-[#9CA3AF] focus:border-[#111827] focus:bg-white focus:outline-none"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="new-profile-name-input"
                      className="mb-1.5 block font-medium text-[#374151]"
                    >
                      显示名称
                    </label>
                    <input
                      id="new-profile-name-input"
                      type="text"
                      value={newProfileName}
                      onChange={(e) => setNewProfileName(e.target.value)}
                      placeholder="如 质量审核"
                      required
                      className="w-full rounded-lg border border-[#E5E7EB] bg-[#F9FAFB] px-3 py-2 text-[#1F2328] placeholder:text-[#9CA3AF] focus:border-[#111827] focus:bg-white focus:outline-none"
                    />
                  </div>
                </div>

                <div>
                  <label
                    htmlFor="new-profile-desc-input"
                    className="mb-1.5 block font-medium text-[#374151]"
                  >
                    描述（可选）
                  </label>
                  <textarea
                    id="new-profile-desc-input"
                    rows={2}
                    value={newProfileDesc}
                    onChange={(e) => setNewProfileDesc(e.target.value)}
                    placeholder="说明此 Profile 的职责与权限边界"
                    className="w-full rounded-lg border border-[#E5E7EB] bg-[#F9FAFB] px-3 py-2 text-[#1F2328] placeholder:text-[#9CA3AF] focus:border-[#111827] focus:bg-white focus:outline-none"
                  />
                </div>

                <div>
                  <label
                    htmlFor="new-profile-policy-select"
                    className="mb-1.5 block font-medium text-[#374151]"
                  >
                    默认审批策略
                  </label>
                  <CustomSelect
                    id="new-profile-policy-select"
                    ariaLabel="新建 Profile 默认审批策略"
                    value={newProfilePolicy}
                    options={APPROVAL_POLICY_OPTIONS}
                    onChange={(val) => setNewProfilePolicy(val as ApprovalPolicy)}
                    className="w-full"
                  />
                </div>

                <div className="flex justify-end gap-2 pt-2">
                  {profile && (
                    <button
                      type="button"
                      onClick={() => {
                        setNotice(null);
                        setCreatingProfile(false);
                      }}
                      className="rounded-lg border border-[#E5E7EB] bg-white px-4 py-2 font-medium text-[#374151] transition hover:bg-[#F7F8FA]"
                    >
                      取消
                    </button>
                  )}
                  <button
                    type="submit"
                    disabled={creatingBusy}
                    className="rounded-lg bg-[#111827] px-4 py-2 font-medium text-white transition hover:bg-[#1F2937] disabled:opacity-50"
                  >
                    {creatingBusy ? '创建中...' : '创建 Profile'}
                  </button>
                </div>
              </form>
            ) : (
              <>
            {activeTab === 'overview' && (
              <div className="space-y-6">
                {/* Runtime section */}
                <section className="space-y-2.5">
                  <div className="flex items-baseline justify-between">
                    <h3 className="text-[13px] font-semibold text-[#111827]">运行时状态</h3>
                    <span className="font-mono text-[11px] text-[#9CA3AF]">
                      ~/.anything-agy/profiles/{profile.id}/
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-4 rounded-2xl border border-[#EAECEF] bg-white px-4 py-3.5">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="text-[13px] font-medium text-[#111827]">
                          ACP 运行时进程
                        </span>
                        <span
                          className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium ${runtimeMeta.badgeClass}`}
                        >
                          <span className={`h-1.5 w-1.5 rounded-full ${runtimeMeta.dotClass}`} />
                          {runtimeMeta.label}
                        </span>
                      </div>
                      <p className="mt-1 text-[11px] text-[#6B7280]">
                        修改配置后若存在活跃会话将标记为 restart_pending，可在此手动重启立即生效。
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleRestartRuntime()}
                      className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-[#E5E7EB] bg-white px-3 py-1.5 font-medium whitespace-nowrap text-[#1F2328] transition hover:bg-[#F7F8FA]"
                    >
                      <RotateCw className="h-3.5 w-3.5" />
                      重启运行时
                    </button>
                  </div>
                </section>

                {/* Basic & Model defaults form */}
                <section className="space-y-2.5">
                  <h3 className="text-[13px] font-semibold text-[#111827]">基本信息与默认执行配置</h3>
                  <form
                    onSubmit={(e) => void handleSaveOverview(e)}
                    className="divide-y divide-[#F1F3F5] rounded-2xl border border-[#EAECEF] bg-white"
                  >
                    <div className="grid grid-cols-1 gap-4 p-4 sm:grid-cols-2">
                      <div>
                        <label
                          htmlFor="profile-name-input"
                          className="mb-1.5 block font-medium text-[#374151]"
                        >
                          名称
                        </label>
                        <input
                          id="profile-name-input"
                          type="text"
                          value={name}
                          onChange={(e) => setName(e.target.value)}
                          required
                          className="w-full rounded-lg border border-[#E5E7EB] bg-[#F9FAFB] px-3 py-2 text-[#1F2328] focus:border-[#111827] focus:bg-white focus:outline-none"
                        />
                      </div>

                      <div>
                        <label
                          htmlFor="profile-default-policy"
                          className="mb-1.5 block font-medium text-[#374151]"
                        >
                          默认审批策略
                        </label>
                        <CustomSelect
                          id="profile-default-policy"
                          ariaLabel="默认审批策略"
                          value={defaultApprovalPolicy}
                          options={APPROVAL_POLICY_OPTIONS}
                          onChange={(val) => setDefaultApprovalPolicy(val as ApprovalPolicy)}
                          className="w-full"
                        />
                      </div>
                    </div>

                    <div className="p-4">
                      <label
                        htmlFor="profile-desc-input"
                        className="mb-1.5 block font-medium text-[#374151]"
                      >
                        描述
                      </label>
                      <textarea
                        id="profile-desc-input"
                        rows={2}
                        value={description}
                        onChange={(e) => setDescription(e.target.value)}
                        className="w-full rounded-lg border border-[#E5E7EB] bg-[#F9FAFB] px-3 py-2 text-[#1F2328] focus:border-[#111827] focus:bg-white focus:outline-none"
                      />
                    </div>

                    <div className="grid grid-cols-1 gap-4 p-4 sm:grid-cols-2">
                      <div>
                        <div className="mb-1.5 flex items-center justify-between">
                          <label
                            htmlFor="profile-default-model"
                            className="font-medium text-[#374151]"
                          >
                            默认模型 ID
                          </label>
                          <button
                            type="button"
                            onClick={() => void fetchModels(activeProfileId, { refresh: true })}
                            className="inline-flex items-center gap-1 text-[11px] font-medium whitespace-nowrap text-[#4B5563] hover:text-[#111827]"
                          >
                            <RefreshCw className="h-3 w-3" />
                            探测模型
                          </button>
                        </div>
                        {shouldFallbackModelInput ? (
                          <input
                            id="profile-default-model"
                            type="text"
                            value={defaultModelId}
                            onChange={(e) => setDefaultModelId(e.target.value)}
                            placeholder="手动输入模型 ID"
                            className="w-full rounded-lg border border-[#E5E7EB] bg-[#F9FAFB] px-3 py-2 text-[#1F2328] placeholder:text-[#9CA3AF] focus:border-[#111827] focus:bg-white focus:outline-none"
                          />
                        ) : (
                          <CustomSelect
                            id="profile-default-model"
                            ariaLabel="默认模型 ID"
                            value={defaultModelId}
                            options={modelSelectOptions}
                            onChange={setDefaultModelId}
                            className="w-full"
                          />
                        )}
                        {modelsError && (
                          <p className="mt-1.5 text-[11px] text-[#D97706]">
                            模型探测失败（{modelsError}），已切换为手动输入
                          </p>
                        )}
                      </div>

                      <div>
                        <label
                          htmlFor="profile-default-thought"
                          className="mb-1.5 block font-medium text-[#374151]"
                        >
                          默认思考等级
                        </label>
                        {shouldFallbackThoughtInput ? (
                          <input
                            id="profile-default-thought"
                            type="text"
                            value={defaultThoughtLevel}
                            onChange={(e) => setDefaultThoughtLevel(e.target.value)}
                            placeholder="low / medium / high / xhigh / max"
                            className="w-full rounded-lg border border-[#E5E7EB] bg-[#F9FAFB] px-3 py-2 text-[#1F2328] placeholder:text-[#9CA3AF] focus:border-[#111827] focus:bg-white focus:outline-none"
                          />
                        ) : (
                          <CustomSelect
                            id="profile-default-thought"
                            ariaLabel="默认思考等级"
                            value={defaultThoughtLevel}
                            options={thoughtSelectOptions}
                            onChange={setDefaultThoughtLevel}
                            className="w-full"
                          />
                        )}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-4 px-4 py-3.5">
                      <CustomSwitch
                        checked={includeDefaultCustomizations}
                        onChange={setIncludeDefaultCustomizations}
                        label="启用默认自定义配置"
                        description="关闭后启动 agy 时附加 --include-default-customizations=false"
                      />
                      <button
                        type="submit"
                        className="shrink-0 rounded-lg bg-[#111827] px-4 py-2 font-medium whitespace-nowrap text-white transition hover:bg-[#1F2937]"
                      >
                        保存概览
                      </button>
                    </div>
                  </form>
                </section>

                {/* Clone Profile */}
                <section className="space-y-2.5">
                  <h3 className="text-[13px] font-semibold text-[#111827]">克隆与危险操作</h3>
                  <div className="divide-y divide-[#F1F3F5] rounded-2xl border border-[#EAECEF] bg-white">
                    <form onSubmit={(e) => void handleCloneProfile(e)} className="space-y-3 p-4">
                      <div className="flex items-center gap-1.5 font-medium text-[#111827]">
                        <Copy className="h-3.5 w-3.5 text-[#4B5563]" />
                        <span>克隆此 Profile</span>
                      </div>
                      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                        <input
                          type="text"
                          value={cloneId}
                          onChange={(e) => setCloneId(e.target.value)}
                          placeholder="新 Profile ID"
                          required
                          className="rounded-lg border border-[#E5E7EB] bg-[#F9FAFB] px-3 py-1.5 text-[#1F2328] focus:border-[#111827] focus:bg-white focus:outline-none"
                        />
                        <input
                          type="text"
                          value={cloneName}
                          onChange={(e) => setCloneName(e.target.value)}
                          placeholder="新显示名称"
                          required
                          className="rounded-lg border border-[#E5E7EB] bg-[#F9FAFB] px-3 py-1.5 text-[#1F2328] focus:border-[#111827] focus:bg-white focus:outline-none"
                        />
                      </div>
                      <div className="flex flex-wrap items-center justify-between gap-3 pt-0.5">
                        <CustomSwitch
                          checked={cloneIncludePluginData}
                          onChange={setCloneIncludePluginData}
                          label="同时复制 plugin_data（不复制密钥与对话历史）"
                        />
                        <button
                          type="submit"
                          className="shrink-0 rounded-lg border border-[#E5E7EB] bg-white px-3.5 py-1.5 font-medium whitespace-nowrap text-[#1F2328] transition hover:bg-[#F7F8FA]"
                        >
                          克隆 Profile
                        </button>
                      </div>
                    </form>

                    <div className="flex flex-wrap items-center justify-between gap-3 bg-[#FEF2F2]/40 p-4">
                      <CustomSwitch
                        checked={forceDelete}
                        onChange={setForceDelete}
                        label="删除时强制终止活跃进程 (force)"
                      />
                      <button
                        type="button"
                        onClick={() => void handleDeleteProfile()}
                        className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-[#DC2626] px-3.5 py-1.5 font-medium whitespace-nowrap text-white transition hover:bg-[#B91C1C]"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                        删除 Profile
                      </button>
                    </div>
                  </div>
                </section>
              </div>
            )}

            {activeTab === 'rules' && (
              <form
                onSubmit={(e) => void handleSaveRules(e)}
                className="flex h-full flex-col space-y-3"
              >
                <div className="flex items-center justify-between">
                  <label htmlFor="profile-rules-editor" className="font-medium text-[#111827]">
                    AGENTS.md（Profile 独占全局规则）
                  </label>
                  {rulesLoading && <span className="text-[#6B7280]">加载中...</span>}
                </div>
                <textarea
                  id="profile-rules-editor"
                  rows={18}
                  value={rulesContent}
                  onChange={(e) => setRulesContent(e.target.value)}
                  className="w-full flex-1 rounded-2xl border border-[#E5E7EB] bg-[#F9FAFB] p-4 font-mono text-xs leading-relaxed text-[#1F2328] placeholder:text-[#9CA3AF] focus:border-[#111827] focus:bg-white focus:outline-none"
                  placeholder="# 在此编写该 Profile 专属的系统指令..."
                />
                <div className="flex items-center justify-between pt-1">
                  <span className="text-[11px] text-[#6B7280]">
                    路径：~/.anything-agy/profiles/{profile.id}/AGENTS.md
                  </span>
                  <button
                    type="submit"
                    className="rounded-lg bg-[#111827] px-4 py-2 font-medium whitespace-nowrap text-white transition hover:bg-[#1F2937]"
                  >
                    保存规则
                  </button>
                </div>
              </form>
            )}

            {activeTab === 'plugins' && (
              <div className="space-y-6">
                {/* Installed plugins */}
                <section className="space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-[13px] font-semibold text-[#111827]">
                      本 Profile 已安装插件
                    </h3>
                    <CustomSwitch
                      checked={purgeDataOnUninstall}
                      onChange={setPurgeDataOnUninstall}
                      label="同时清空记忆数据 (purgeData)"
                    />
                  </div>

                  {profilePlugins.length === 0 ? (
                    <div className="rounded-2xl border border-[#EAECEF] bg-[#F9FAFB] p-4 text-[#9CA3AF]">
                      当前 Profile 尚未安装任何插件
                    </div>
                  ) : (
                    <div className="divide-y divide-[#F1F3F5] rounded-2xl border border-[#EAECEF] bg-white">
                      {profilePlugins.map((pl) => (
                        <div
                          key={pl.name}
                          className="flex items-center justify-between gap-4 px-4 py-3"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-2 font-medium text-[#111827]">
                              <span>{pl.displayName ?? pl.name}</span>
                              {pl.version && (
                                <span className="text-[11px] text-[#6B7280]">v{pl.version}</span>
                              )}
                              {pl.hasData && (
                                <span className="rounded-md bg-[#EEF2FF] px-1.5 py-0.5 text-[10px] font-medium text-[#4338CA]">
                                  含独立数据
                                </span>
                              )}
                            </div>
                            {pl.description && (
                              <div className="mt-1 text-[11px] leading-relaxed text-[#6B7280]">
                                {pl.description}
                              </div>
                            )}
                          </div>

                          <div className="flex shrink-0 items-center gap-2">
                            <button
                              type="button"
                              disabled={pluginsBusy}
                              onClick={() => void handleTogglePlugin(pl)}
                              className={`shrink-0 rounded-lg px-2.5 py-1 text-[11px] font-medium whitespace-nowrap transition ${
                                pl.enabled
                                  ? 'bg-[#ECFDF5] text-[#047857] hover:bg-[#D1FAE5]'
                                  : 'bg-[#EAECEF] text-[#4B5563] hover:bg-[#E5E7EB]'
                              }`}
                            >
                              {pl.enabled ? '已启用' : '已禁用'}
                            </button>
                            <button
                              type="button"
                              disabled={pluginsBusy}
                              onClick={() => void handleUninstallPlugin(pl.name)}
                              className="shrink-0 rounded-lg border border-[#FECACA] bg-white px-2.5 py-1 text-[11px] font-medium whitespace-nowrap text-[#B91C1C] transition hover:bg-[#FEF2F2]"
                            >
                              卸载
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </section>

                {/* Host plugins clone */}
                <section className="space-y-2.5">
                  <div>
                    <h3 className="text-[13px] font-semibold text-[#111827]">宿主插件</h3>
                    <p className="mt-0.5 text-[11px] text-[#6B7280]">
                      只读发现宿主 ~/.gemini/config/plugins，纯代码克隆且严格不复制 plugin-data。
                    </p>
                  </div>
                  {hostPlugins.length === 0 ? (
                    <div className="rounded-2xl border border-[#EAECEF] bg-[#F9FAFB] p-4 text-[#9CA3AF]">
                      宿主 ~/.gemini/config/plugins 未发现可克隆插件
                    </div>
                  ) : (
                    <div className="divide-y divide-[#F1F3F5] rounded-2xl border border-[#EAECEF] bg-white">
                      {hostPlugins.map((hp) => (
                        <div
                          key={hp.id}
                          className="flex items-center justify-between gap-4 px-4 py-3"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2 font-medium text-[#111827]">
                              <span>{hp.displayName ?? hp.name}</span>
                              {hp.version && (
                                <span className="text-[11px] text-[#6B7280]">v{hp.version}</span>
                              )}
                            </div>
                            <div className="mt-0.5 truncate font-mono text-[10px] text-[#9CA3AF]">
                              {hp.path}
                            </div>
                          </div>
                          <button
                            type="button"
                            disabled={pluginsBusy}
                            aria-label={`克隆 ${hp.displayName ?? hp.name}`}
                            onClick={() => void handleCloneHostPlugin(hp)}
                            className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-[#111827] px-3 py-1.5 text-[11px] font-medium whitespace-nowrap text-white transition hover:bg-[#1F2937] disabled:opacity-50"
                          >
                            <Copy className="h-3 w-3" />
                            一键克隆
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </section>

                {/* Isolated install */}
                <section className="space-y-2.5">
                  <h3 className="text-[13px] font-semibold text-[#111827]">隔离安装外部插件</h3>
                  <form
                    onSubmit={(e) => void handleInstallPlugin(e)}
                    className="space-y-3 rounded-2xl border border-[#EAECEF] bg-[#F9FAFB] p-4"
                  >
                    <div className="flex items-center gap-1.5 text-xs font-medium text-[#111827]">
                      <Download className="h-3.5 w-3.5 text-[#4B5563]" />
                      <span>本地路径 / GitHub URL / 插件名称</span>
                    </div>
                    <div className="flex gap-2">
                      <input
                        type="text"
                        value={installTarget}
                        onChange={(e) => setInstallTarget(e.target.value)}
                        placeholder="如 https://github.com/org/plugin 或 C:\path\to\plugin"
                        className="min-w-0 flex-1 rounded-lg border border-[#E5E7EB] bg-white px-3 py-2 text-[#1F2328] focus:border-[#111827] focus:outline-none"
                      />
                      {supportsNativePicker && (
                        <button
                          type="button"
                          disabled={pluginsBusy}
                          onClick={() => void handlePickPluginDirectory()}
                          className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-[#E5E7EB] bg-white px-3 py-2 font-medium whitespace-nowrap text-[#374151] transition hover:bg-[#F7F8FA] hover:text-[#111827] disabled:opacity-50"
                        >
                          <FolderOpen className="h-3.5 w-3.5" />
                          选择文件夹
                        </button>
                      )}
                      <button
                        type="submit"
                        disabled={pluginsBusy || !installTarget.trim()}
                        className="shrink-0 rounded-lg bg-[#111827] px-3.5 py-2 font-medium whitespace-nowrap text-white transition hover:bg-[#1F2937] disabled:opacity-50"
                      >
                        隔离安装
                      </button>
                    </div>
                    <CustomSwitch
                      checked={installOverwrite}
                      onChange={setInstallOverwrite}
                      label="若已存在同名插件则覆盖 (overwrite)"
                    />
                  </form>
                </section>
              </div>
            )}

            {activeTab === 'mcp' && (
              <form
                onSubmit={(e) => void handleSaveMcp(e)}
                className="flex h-full flex-col space-y-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label htmlFor="profile-mcp-editor" className="font-medium text-[#111827]">
                    mcp_config.json（Profile 独占 MCP 服务配置）
                  </label>
                  {mcpValidation.valid ? (
                    <span className="rounded-full border border-[#A7F3D0] bg-[#ECFDF5] px-2.5 py-0.5 text-[11px] font-medium text-[#047857]">
                      JSON 语法有效
                    </span>
                  ) : (
                    <span className="rounded-full border border-[#FECACA] bg-[#FEF2F2] px-2.5 py-0.5 text-[11px] font-medium text-[#DC2626]">
                      {mcpValidation.error}
                    </span>
                  )}
                </div>
                <textarea
                  id="profile-mcp-editor"
                  rows={16}
                  value={mcpText}
                  onChange={(e) => setMcpText(e.target.value)}
                  className={`w-full flex-1 rounded-2xl border bg-[#F9FAFB] p-4 font-mono text-xs leading-relaxed text-[#1F2328] focus:bg-white focus:outline-none ${
                    mcpValidation.valid
                      ? 'border-[#E5E7EB] focus:border-[#111827]'
                      : 'border-[#FCA5A5] focus:border-[#DC2626]'
                  }`}
                />
                <div className="flex items-center justify-between pt-1">
                  <span className="text-[11px] text-[#6B7280]">
                    路径：~/.anything-agy/profiles/{profile.id}/config/mcp_config.json
                  </span>
                  <button
                    type="submit"
                    disabled={!mcpValidation.valid}
                    className="rounded-lg bg-[#111827] px-4 py-2 font-medium whitespace-nowrap text-white transition hover:bg-[#1F2937] disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    保存 MCP
                  </button>
                </div>
              </form>
            )}

            {activeTab === 'auth' && (
              <div className="space-y-6">
                {/* Settings / Permissions */}
                <section className="space-y-2.5">
                  <div className="flex items-center gap-1.5 text-[13px] font-semibold text-[#111827]">
                    <Shield className="h-4 w-4 text-[#4B5563]" />
                    <span>工具与沙箱权限（settings.json）</span>
                  </div>
                  <form
                    onSubmit={(e) => void handleSavePermissions(e)}
                    className="divide-y divide-[#F1F3F5] rounded-2xl border border-[#EAECEF] bg-white"
                  >
                    <div className="grid grid-cols-1 gap-4 p-4 sm:grid-cols-2">
                      <div>
                        <label
                          htmlFor="perm-agent-mode"
                          className="mb-1.5 block font-medium text-[#374151]"
                        >
                          Agent 模式 (agentMode)
                        </label>
                        <CustomSelect
                          id="perm-agent-mode"
                          ariaLabel="Agent 模式 (agentMode)"
                          value={agentMode}
                          options={AGENT_MODE_OPTIONS}
                          onChange={(val) => setAgentMode(val as AgentMode)}
                          className="w-full"
                        />
                      </div>

                      <div>
                        <label
                          htmlFor="perm-tool-perm"
                          className="mb-1.5 block font-medium text-[#374151]"
                        >
                          工具权限 (toolPermission)
                        </label>
                        <CustomSelect
                          id="perm-tool-perm"
                          ariaLabel="工具权限 (toolPermission)"
                          value={toolPermission}
                          options={TOOL_PERMISSION_OPTIONS}
                          onChange={(val) => setToolPermission(val as ToolPermission)}
                          className="w-full"
                        />
                      </div>
                    </div>

                    <div className="flex items-center justify-between gap-4 px-4 py-3.5">
                      <div>
                        <div className="font-medium text-[#111827]">默认审批策略</div>
                        <div className="mt-0.5 text-[11px] text-[#6B7280]">
                          控制工具请求权限时的自动决策方式 (defaultApprovalPolicy)
                        </div>
                      </div>
                      <div className="w-56 shrink-0">
                        <CustomSelect
                          id="perm-approval-policy"
                          ariaLabel="默认审批策略 (defaultApprovalPolicy)"
                          value={defaultApprovalPolicy}
                          options={APPROVAL_POLICY_OPTIONS}
                          onChange={(val) => setDefaultApprovalPolicy(val as ApprovalPolicy)}
                          className="w-full"
                        />
                      </div>
                    </div>

                    <div className="grid grid-cols-1 gap-3 p-4 sm:grid-cols-2">
                      <CustomSwitch
                        checked={enableTerminalSandbox}
                        onChange={setEnableTerminalSandbox}
                        label="启用终端沙箱 (enableTerminalSandbox)"
                      />
                      <CustomSwitch
                        checked={allowNonWorkspaceAccess}
                        onChange={setAllowNonWorkspaceAccess}
                        label="允许访问工作区外目录"
                      />
                    </div>

                    <div className="flex justify-end px-4 py-3">
                      <button
                        type="submit"
                        className="rounded-lg bg-[#111827] px-4 py-1.5 font-medium whitespace-nowrap text-white transition hover:bg-[#1F2937]"
                      >
                        保存权限设置
                      </button>
                    </div>
                  </form>
                </section>

                {/* Auth Mode & Secret */}
                <section className="space-y-2.5">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-1.5 text-[13px] font-semibold text-[#111827]">
                      <KeyRound className="h-4 w-4 text-[#4B5563]" />
                      <span>认证凭据（不回显明文）</span>
                    </div>
                    <span
                      className={`rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
                        profile.hasApiKey
                          ? 'bg-[#ECFDF5] text-[#047857]'
                          : 'bg-[#F3F4F6] text-[#6B7280]'
                      }`}
                    >
                      {profile.hasApiKey ? '已配置密钥' : '未配置密钥'}
                    </span>
                  </div>

                  <form
                    onSubmit={(e) => void handleSaveAuth(e)}
                    className="space-y-4 rounded-2xl border border-[#EAECEF] bg-white p-4"
                  >
                    <CustomRadioGroup
                      ariaLabel="认证方式"
                      value={authMode}
                      options={AUTH_MODE_OPTIONS}
                      onChange={(val) => setAuthMode(val as AuthMode)}
                    />

                    {authMode === 'gemini_api_key' && (
                      <div>
                        <label
                          htmlFor="profile-api-key"
                          className="mb-1.5 block font-medium text-[#374151]"
                        >
                          API Key
                        </label>
                        <input
                          id="profile-api-key"
                          type="password"
                          value={apiKeyInput}
                          onChange={(e) => setApiKeyInput(e.target.value)}
                          placeholder={
                            profile.hasApiKey
                              ? '已配置密钥，留空保持不变或输入新密钥覆盖'
                              : '输入 GEMINI_API_KEY'
                          }
                          className="w-full rounded-lg border border-[#E5E7EB] bg-[#F9FAFB] px-3 py-2 text-[#1F2328] placeholder:text-[#9CA3AF] focus:border-[#111827] focus:bg-white focus:outline-none"
                        />
                      </div>
                    )}

                    <div className="flex flex-wrap items-center gap-2 pt-1">
                      <button
                        type="submit"
                        className="rounded-lg bg-[#111827] px-4 py-1.5 font-medium whitespace-nowrap text-white transition hover:bg-[#1F2937]"
                      >
                        保存认证
                      </button>
                      {profile.hasApiKey && (
                        <button
                          type="button"
                          onClick={() => void handleDeleteSecret()}
                          className="rounded-lg border border-[#FECACA] bg-white px-3 py-1.5 font-medium whitespace-nowrap text-[#B91C1C] transition hover:bg-[#FEF2F2]"
                        >
                          删除密钥并回退 OAuth
                        </button>
                      )}
                    </div>
                  </form>
                </section>
              </div>
            )}
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
