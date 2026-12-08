import { useEffect, useState, type FormEvent } from 'react';
import { ArrowUp, Folder, FolderOpen, Plus, Trash2, X } from 'lucide-react';
import type { ApprovalPolicy, ThoughtLevel } from '@anything-agy/protocol';
import type { FsEntry } from '../api/client';
import { useWorkbenchClient, useWorkbenchStore } from '../store/workbench-store';
import { CustomSelect } from './ui/CustomSelect';

interface WorkspacePickerModalProps {
  open: boolean;
  initialWorkspacePath?: string;
  initialProfileId?: string;
  onClose: () => void;
}

const APPROVAL_POLICY_OPTIONS = [
  { value: 'interactive', label: '交互审批 (interactive)' },
  { value: 'auto_deny', label: '自动拒绝 (auto_deny)' },
  { value: 'auto_allow', label: '自动允许单次 (auto_allow)' },
];

const DEFAULT_THOUGHT_OPTIONS = [
  { value: '', label: '默认' },
  { value: 'low', label: 'low' },
  { value: 'medium', label: 'medium' },
  { value: 'high', label: 'high' },
  { value: 'xhigh', label: 'xhigh' },
  { value: 'max', label: 'max' },
];

const DEFAULT_MODE_CHOICES = [
  { value: 'auto', label: 'Turbo (auto)' },
  { value: 'default', label: 'Default' },
  { value: 'accept-edits', label: 'Accept Edits' },
  { value: 'plan', label: 'Plan' },
];

export function WorkspacePickerModal({
  open,
  initialWorkspacePath,
  initialProfileId,
  onClose,
}: WorkspacePickerModalProps) {
  const client = useWorkbenchClient();
  const supportsNativePicker = useWorkbenchStore(
    (s) => (s.health?.directoryPickerMode ?? 'native') === 'native',
  );
  const activeProfileId = useWorkbenchStore((s) => s.activeProfileId);
  const profiles = useWorkbenchStore((s) => s.profiles);
  const modelsByProfile = useWorkbenchStore((s) => s.modelsByProfile);
  const modelsErrorByProfile = useWorkbenchStore((s) => s.modelsErrorByProfile);
  const fetchModels = useWorkbenchStore((s) => s.fetchModels);
  const createSession = useWorkbenchStore((s) => s.createSession);

  const [selectedProfileId, setSelectedProfileId] = useState('');
  const targetProfileId = selectedProfileId || activeProfileId || profiles[0]?.id || '';
  const targetProfile = profiles.find((p) => p.id === targetProfileId);

  const [workspacePath, setWorkspacePath] = useState('');
  const [additionalDirInput, setAdditionalDirInput] = useState('');
  const [additionalDirs, setAdditionalDirs] = useState<string[]>([]);
  const [title, setTitle] = useState('');
  const [modelId, setModelId] = useState('');
  const [thoughtLevel, setThoughtLevel] = useState<ThoughtLevel | ''>('');
  const [mode, setMode] = useState('auto');
  const [approvalPolicy, setApprovalPolicy] = useState<ApprovalPolicy>('interactive');

  const [currentBrowsePath, setCurrentBrowsePath] = useState<string | null>(null);
  const [parentBrowsePath, setParentBrowsePath] = useState<string | null>(null);
  const [fsEntries, setFsEntries] = useState<FsEntry[]>([]);
  const [fsError, setFsError] = useState<string | null>(null);
  const [pickerError, setPickerError] = useState<string | null>(null);
  const [pickingDir, setPickingDir] = useState<'workspace' | 'additional' | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const loadDirectory = async (dirPath?: string) => {
    setFsError(null);
    try {
      const res = await client.listFs(dirPath);
      setCurrentBrowsePath(res.currentPath);
      setParentBrowsePath(res.parentPath);
      setFsEntries(res.entries);
      if (res.currentPath) {
        setWorkspacePath(res.currentPath);
      }
    } catch (err) {
      setFsError(err instanceof Error ? err.message : String(err));
    }
  };

  useEffect(() => {
    if (!open) return;
    const initialPid =
      initialProfileId && profiles.some((p) => p.id === initialProfileId)
        ? initialProfileId
        : (activeProfileId ?? profiles[0]?.id ?? '');
    const initialProfile = profiles.find((p) => p.id === initialPid);
    setSelectedProfileId(initialPid);
    setTitle('');
    setAdditionalDirs([]);
    setAdditionalDirInput('');
    setMode('auto');
    setModelId(initialProfile?.defaultModelId ?? '');
    setThoughtLevel(initialProfile?.defaultThoughtLevel ?? '');
    setApprovalPolicy(initialProfile?.defaultApprovalPolicy ?? 'interactive');
    setPickerError(null);
    setSubmitError(null);
    if (initialWorkspacePath) {
      setWorkspacePath(initialWorkspacePath);
      void loadDirectory(initialWorkspacePath);
    } else {
      void loadDirectory();
    }
    if (initialPid && !modelsByProfile[initialPid] && !modelsErrorByProfile[initialPid]) {
      void fetchModels(initialPid);
    }
  }, [open, activeProfileId, initialWorkspacePath, initialProfileId]);

  if (!open || !targetProfileId) {
    return null;
  }

  const discovery = modelsByProfile[targetProfileId];
  const modelOption = discovery?.configOptions.find((c) => c.id === 'model');
  const thoughtOption = discovery?.configOptions.find((c) => c.id === 'thought_level');
  const modeOption = discovery?.configOptions.find((c) => c.id === 'mode');

  const modelChoices = [
    { value: '', label: '默认' },
    ...(modelOption?.options.map((o) => ({ value: o.value, label: o.name })) ?? []),
  ];
  const thoughtChoices = thoughtOption?.options.length
    ? [{ value: '', label: '默认' }, ...thoughtOption.options.map((o) => ({ value: o.value, label: o.name }))]
    : DEFAULT_THOUGHT_OPTIONS;
  const discoveredModeChoices =
    modeOption?.options.length
      ? modeOption.options.map((o) => ({
          value: o.value,
          label: o.value === 'auto' ? 'Turbo (auto)' : o.name,
        }))
      : (discovery?.modes ?? []).map((m) => ({
          value: m.id,
          label: m.id === 'auto' ? 'Turbo (auto)' : m.name,
        }));
  const modeChoices = [...DEFAULT_MODE_CHOICES];
  for (const m of discoveredModeChoices) {
    if (!modeChoices.some((item) => item.value === m.value)) {
      modeChoices.push(m);
    }
  }

  const handleProfileChange = (nextPid: string) => {
    setSelectedProfileId(nextPid);
    const nextProfile = profiles.find((p) => p.id === nextPid);
    if (nextProfile) {
      setModelId(nextProfile.defaultModelId ?? '');
      setThoughtLevel(nextProfile.defaultThoughtLevel ?? '');
      setApprovalPolicy(nextProfile.defaultApprovalPolicy ?? 'interactive');
    }
    if (nextPid && !modelsByProfile[nextPid] && !modelsErrorByProfile[nextPid]) {
      void fetchModels(nextPid);
    }
  };

  const handlePickWorkspaceDirectory = async () => {
    setPickerError(null);
    setPickingDir('workspace');
    try {
      const res = await client.pickDirectory({
        initialPath: workspacePath.trim() || undefined,
        title: '选择工作区目录',
      });
      if (!res.cancelled && res.path) {
        setWorkspacePath(res.path);
        void loadDirectory(res.path);
      }
    } catch {
      setPickerError('当前环境无法唤起系统文件夹选择框，请直接在下方目录列表中点选或手动输入路径');
    } finally {
      setPickingDir(null);
    }
  };

  const handlePickAdditionalDirectory = async () => {
    setPickerError(null);
    setPickingDir('additional');
    try {
      const res = await client.pickDirectory({
        initialPath: additionalDirInput.trim() || workspacePath.trim() || undefined,
        title: '选择附加工作目录',
      });
      if (!res.cancelled && res.path) {
        const picked = res.path;
        setAdditionalDirs((prev) => (prev.includes(picked) ? prev : [...prev, picked]));
      }
    } catch {
      setPickerError('当前环境无法唤起系统文件夹选择框，请直接手动输入附加目录绝对路径');
    } finally {
      setPickingDir(null);
    }
  };

  const handleAddAdditionalDir = () => {
    const trimmed = additionalDirInput.trim();
    if (!trimmed || additionalDirs.includes(trimmed)) return;
    setAdditionalDirs((prev) => [...prev, trimmed]);
    setAdditionalDirInput('');
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!workspacePath.trim()) {
      setSubmitError('请选择或输入工作区目录路径');
      return;
    }
    setSubmitError(null);
    setSubmitting(true);
    try {
      await createSession({
        profileId: targetProfileId,
        workspacePath: workspacePath.trim(),
        ...(additionalDirs.length > 0 ? { additionalDirs } : {}),
        ...(title.trim() ? { title: title.trim() } : {}),
        ...(modelId.trim() ? { modelId: modelId.trim() } : {}),
        ...(thoughtLevel ? { thoughtLevel } : {}),
        ...(mode ? { mode } : {}),
        approvalPolicy,
        source: 'web',
      });
      onClose();
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-40 flex items-center justify-center bg-[#111827]/25 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-label="新建隔离会话"
    >
      <div className="agy-popover flex max-h-[90vh] w-full max-w-2xl flex-col rounded-2xl border border-[#E5E7EB] bg-white shadow-[0_24px_60px_rgba(15,23,42,0.14)]">
        <div className="flex items-center justify-between border-b border-[#EAECEF] px-5 py-4">
          <div>
            <h2 className="text-sm font-semibold text-[#111827]">新建隔离会话</h2>
            <p className="mt-0.5 text-xs text-[#6B7280]">
              Profile: <span className="font-medium text-[#111827]">{targetProfile?.name ?? targetProfileId}</span>
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭弹窗"
            className="rounded-lg p-1.5 text-[#6B7280] transition hover:bg-[#F3F4F6] hover:text-[#111827]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form
          onSubmit={(e) => void handleSubmit(e)}
          className="flex-1 space-y-4 overflow-y-auto p-5 text-xs"
        >
          {profiles.length > 1 && (
            <div>
              <label htmlFor="ws-profile" className="mb-1 block font-medium text-[#374151]">
                使用 Profile
              </label>
              <CustomSelect
                id="ws-profile"
                ariaLabel="使用 Profile"
                value={targetProfileId}
                options={profiles.map((p) => ({
                  value: p.id,
                  label: p.name,
                  description: `隔离:${p.id}`,
                }))}
                onChange={handleProfileChange}
                className="w-full"
              />
            </div>
          )}

          <div>
            <label htmlFor="ws-path-input" className="mb-1 block font-medium text-[#374151]">
              工作区目录路径（Workspace）
            </label>
            <div className="flex gap-2">
              <input
                id="ws-path-input"
                type="text"
                value={workspacePath}
                onChange={(e) => setWorkspacePath(e.target.value)}
                placeholder={
                  supportsNativePicker
                    ? '输入绝对路径或点击选择文件夹'
                    : '输入绝对路径或在下方目录列表中点选'
                }
                className="flex-1 rounded-lg border border-[#E5E7EB] bg-[#F9FAFB] px-3 py-1.5 text-[#1F2328] placeholder:text-[#9CA3AF] focus:border-[#111827] focus:bg-white focus:outline-none"
              />
              {supportsNativePicker && (
                <button
                  type="button"
                  disabled={pickingDir !== null}
                  onClick={() => void handlePickWorkspaceDirectory()}
                  className="inline-flex items-center gap-1 rounded-lg border border-[#E5E7EB] bg-white px-3 py-1.5 font-medium text-[#374151] transition hover:bg-[#F7F8FA] hover:text-[#111827] disabled:opacity-50"
                >
                  <FolderOpen className="h-3.5 w-3.5" />
                  {pickingDir === 'workspace' ? '打开中...' : '选择文件夹'}
                </button>
              )}
              <button
                type="button"
                onClick={() => void loadDirectory(workspacePath.trim() || undefined)}
                className="rounded-lg border border-[#E5E7EB] bg-white px-3 py-1.5 font-medium text-[#374151] transition hover:bg-[#F7F8FA] hover:text-[#111827]"
              >
                定位
              </button>
            </div>
            {pickerError && (
              <p className="mt-1.5 text-[11px] text-[#B45309]">{pickerError}</p>
            )}
          </div>

          {/* Directory Browser */}
          <div className="overflow-hidden rounded-xl border border-[#EAECEF] bg-[#F9FAFB]">
            <div className="flex items-center justify-between border-b border-[#EAECEF] bg-[#F3F4F6] px-3 py-2 text-[11px] text-[#4B5563]">
              <span className="truncate font-mono">
                {currentBrowsePath ?? '磁盘根目录'}
              </span>
              {parentBrowsePath && (
                <button
                  type="button"
                  onClick={() => void loadDirectory(parentBrowsePath)}
                  className="flex items-center gap-1 rounded-md bg-white px-2 py-0.5 text-[#374151] shadow-2xs hover:bg-[#F7F8FA]"
                >
                  <ArrowUp className="h-3 w-3" />
                  上级
                </button>
              )}
            </div>
            {fsError ? (
              <div className="px-3 py-2 text-[#DC2626]">{fsError}</div>
            ) : (
              <div className="max-h-36 divide-y divide-[#EAECEF] overflow-y-auto bg-white">
                {fsEntries.length === 0 ? (
                  <div className="px-3 py-2 text-[#9CA3AF]">无子目录</div>
                ) : (
                  fsEntries.map((entry) => (
                    <button
                      key={entry.path}
                      type="button"
                      onClick={() => void loadDirectory(entry.path)}
                      className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[#374151] transition hover:bg-[#F7F8FA] hover:text-[#111827]"
                    >
                      <Folder className="h-3.5 w-3.5 shrink-0 text-[#6B7280]" />
                      <span className="truncate">{entry.name}</span>
                    </button>
                  ))
                )}
              </div>
            )}
          </div>

          {/* Additional Directories */}
          <div>
            <label className="mb-1 block font-medium text-[#374151]">
              附加工作目录（Additional Directories，可选）
            </label>
            <div className="flex gap-2">
              <input
                type="text"
                value={additionalDirInput}
                onChange={(e) => setAdditionalDirInput(e.target.value)}
                placeholder="附加目录绝对路径"
                className="flex-1 rounded-lg border border-[#E5E7EB] bg-[#F9FAFB] px-3 py-1.5 text-[#1F2328] placeholder:text-[#9CA3AF] focus:border-[#111827] focus:bg-white focus:outline-none"
              />
              {supportsNativePicker && (
                <button
                  type="button"
                  disabled={pickingDir !== null}
                  onClick={() => void handlePickAdditionalDirectory()}
                  className="flex items-center gap-1 rounded-lg border border-[#E5E7EB] bg-white px-3 py-1.5 font-medium text-[#374151] transition hover:bg-[#F7F8FA] hover:text-[#111827] disabled:opacity-50"
                >
                  <FolderOpen className="h-3.5 w-3.5" />
                  {pickingDir === 'additional' ? '打开中...' : '选择文件夹'}
                </button>
              )}
              <button
                type="button"
                onClick={handleAddAdditionalDir}
                className="flex items-center gap-1 rounded-lg border border-[#E5E7EB] bg-white px-3 py-1.5 font-medium text-[#374151] transition hover:bg-[#F7F8FA] hover:text-[#111827]"
              >
                <Plus className="h-3.5 w-3.5" />
                添加
              </button>
            </div>
            {additionalDirs.length > 0 && (
              <div className="mt-2 flex flex-wrap gap-1.5">
                {additionalDirs.map((dir) => (
                  <span
                    key={dir}
                    className="inline-flex items-center gap-1 rounded-md border border-[#E5E7EB] bg-[#F7F8FA] px-2 py-1 text-[11px] text-[#374151]"
                  >
                    <span className="max-w-xs truncate">{dir}</span>
                    <button
                      type="button"
                      onClick={() =>
                        setAdditionalDirs((prev) => prev.filter((item) => item !== dir))
                      }
                      className="text-[#9CA3AF] hover:text-[#DC2626]"
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  </span>
                ))}
              </div>
            )}
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="ws-title" className="mb-1 block font-medium text-[#374151]">
                会话标题（可选）
              </label>
              <input
                id="ws-title"
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="默认自动命名"
                className="w-full rounded-lg border border-[#E5E7EB] bg-[#F9FAFB] px-3 py-1.5 text-[#1F2328] placeholder:text-[#9CA3AF] focus:border-[#111827] focus:bg-white focus:outline-none"
              />
            </div>

            <div>
              <label htmlFor="ws-policy" className="mb-1 block font-medium text-[#374151]">
                权限审批策略
              </label>
              <CustomSelect
                id="ws-policy"
                ariaLabel="权限审批策略"
                value={approvalPolicy}
                options={APPROVAL_POLICY_OPTIONS}
                onChange={(val) => setApprovalPolicy(val as ApprovalPolicy)}
                className="w-full"
              />
            </div>

            <div>
              <label htmlFor="ws-model" className="mb-1 block font-medium text-[#374151]">
                模型（Model）
              </label>
              {modelOption && modelOption.options.length > 0 ? (
                <CustomSelect
                  id="ws-model"
                  ariaLabel="模型（Model）"
                  value={modelId}
                  options={modelChoices}
                  onChange={setModelId}
                  className="w-full"
                />
              ) : (
                <input
                  id="ws-model"
                  type="text"
                  value={modelId}
                  onChange={(e) => setModelId(e.target.value)}
                  placeholder="如 gemini-2.5-pro"
                  className="w-full rounded-lg border border-[#E5E7EB] bg-[#F9FAFB] px-3 py-1.5 text-[#1F2328] placeholder:text-[#9CA3AF] focus:border-[#111827] focus:bg-white focus:outline-none"
                />
              )}
            </div>

            <div>
              <label htmlFor="ws-thought" className="mb-1 block font-medium text-[#374151]">
                思考等级（Thought Level）
              </label>
              <CustomSelect
                id="ws-thought"
                ariaLabel="思考等级（Thought Level）"
                value={thoughtLevel}
                options={thoughtChoices}
                onChange={(val) => setThoughtLevel(val as ThoughtLevel | '')}
                className="w-full"
              />
            </div>
          </div>

          <div>
            <label htmlFor="ws-mode" className="mb-1 block font-medium text-[#374151]">
              模式（Mode）
            </label>
            <CustomSelect
              id="ws-mode"
              ariaLabel="模式（Mode）"
              value={mode}
              options={modeChoices}
              onChange={setMode}
              className="w-full"
            />
          </div>

          {submitError && (
            <div className="rounded-xl border border-[#FECACA] bg-[#FEF2F2] px-3 py-2 text-[#B91C1C]">
              {submitError}
            </div>
          )}

          <div className="flex justify-end gap-2 border-t border-[#EAECEF] pt-3">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-[#E5E7EB] bg-white px-4 py-1.5 font-medium text-[#374151] transition hover:bg-[#F7F8FA]"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="rounded-lg bg-[#111827] px-4 py-1.5 font-medium text-white transition hover:bg-[#1F2937] disabled:opacity-50"
            >
              {submitting ? '启动中...' : '创建并进入会话'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
