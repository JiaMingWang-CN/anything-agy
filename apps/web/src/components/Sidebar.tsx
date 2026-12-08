import { useEffect, useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Folder,
  FolderOpen,
  Layers,
  Loader2,
  MessageSquarePlus,
  Plus,
  Settings,
  X,
} from 'lucide-react';
import type { SessionRecord, SessionStatus } from '@anything-agy/protocol';
import { useWorkbenchStore } from '../store/workbench-store';

export interface NewSessionPreset {
  workspacePath?: string;
  profileId?: string;
}

interface SidebarProps {
  onOpenProfileSettings: (profileId: string | null) => void;
  onOpenNewSession: (preset?: NewSessionPreset) => void;
}

interface ProfileSessionGroup {
  profileId: string;
  profileName: string;
  latestUpdatedAt: string;
  sessions: SessionRecord[];
}

interface WorkspaceGroup {
  key: string;
  workspacePath: string;
  label: string;
  latestUpdatedAt: string;
  hasAttention: boolean;
  profileGroups: ProfileSessionGroup[];
}

function normalizeWorkspaceKey(raw: string): string {
  const trimmed = raw.trim();
  if (/^[a-zA-Z]:[\\/]?$/.test(trimmed)) {
    return `${trimmed[0]!.toLowerCase()}:\\`;
  }
  const noTrail = trimmed.replace(/[\\/]+$/, '');
  if (/^[a-zA-Z]:/.test(noTrail)) {
    return noTrail.replace(/\//g, '\\').toLowerCase();
  }
  return noTrail || '/';
}

function getWorkspaceLabel(raw: string): string {
  const trimmed = raw.trim();
  if (/^[a-zA-Z]:[\\/]?$/.test(trimmed)) {
    return `${trimmed[0]!.toUpperCase()}:\\`;
  }
  const noTrail = trimmed.replace(/[\\/]+$/, '');
  const parts = noTrail.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? (trimmed || '/');
}

function formatShortTime(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function getSessionStatusBadge(status: SessionStatus): {
  label: string;
  dotClass: string;
  badgeClass: string;
} {
  switch (status) {
    case 'running':
      return {
        label: '运行中',
        dotClass: 'bg-sky-500 animate-pulse',
        badgeClass: 'bg-[#EFF6FF] text-[#1D4ED8]',
      };
    case 'waiting_approval':
      return {
        label: '待审批',
        dotClass: 'bg-amber-500 animate-pulse',
        badgeClass: 'bg-[#FFFBEB] text-[#B45309]',
      };
    case 'error':
      return {
        label: '异常',
        dotClass: 'bg-rose-500',
        badgeClass: 'bg-[#FEF2F2] text-[#B91C1C]',
      };
    case 'closed':
      return {
        label: '已关闭',
        dotClass: 'bg-[#D1D5DB]',
        badgeClass: 'bg-[#F3F4F6] text-[#6B7280]',
      };
    default:
      return {
        label: '空闲',
        dotClass: 'bg-emerald-500',
        badgeClass: 'bg-[#ECFDF5] text-[#047857]',
      };
  }
}

export function Sidebar({ onOpenProfileSettings, onOpenNewSession }: SidebarProps) {
  const profiles = useWorkbenchStore((s) => s.profiles);
  const activeProfileId = useWorkbenchStore((s) => s.activeProfileId);
  const sessions = useWorkbenchStore((s) => s.sessions);
  const activeSessionId = useWorkbenchStore((s) => s.activeSessionId);
  const selectSession = useWorkbenchStore((s) => s.selectSession);
  const createSession = useWorkbenchStore((s) => s.createSession);

  const [collapsedWorkspaces, setCollapsedWorkspaces] = useState<Record<string, boolean>>({});
  const [collapsedProfiles, setCollapsedProfiles] = useState<Record<string, boolean>>({});
  const [creatingKey, setCreatingKey] = useState<string | null>(null);
  const [quickError, setQuickError] = useState<string | null>(null);

  const profileNameById = useMemo(
    () => new Map(profiles.map((p) => [p.id, p.name])),
    [profiles],
  );

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeSessionId) ?? null,
    [sessions, activeSessionId],
  );
  const displayProfileId = activeSession?.profileId ?? activeProfileId ?? profiles[0]?.id ?? null;

  const workspaceGroups = useMemo<WorkspaceGroup[]>(() => {
    const wsMap = new Map<
      string,
      {
        key: string;
        workspacePath: string;
        label: string;
        latestUpdatedAt: string;
        hasAttention: boolean;
        byProfile: Map<string, SessionRecord[]>;
      }
    >();

    for (const s of sessions) {
      const wsKey = normalizeWorkspaceKey(s.workspacePath);
      let wsEntry = wsMap.get(wsKey);
      if (!wsEntry) {
        wsEntry = {
          key: wsKey,
          workspacePath: s.workspacePath,
          label: getWorkspaceLabel(s.workspacePath),
          latestUpdatedAt: s.updatedAt,
          hasAttention: false,
          byProfile: new Map(),
        };
        wsMap.set(wsKey, wsEntry);
      }

      if (s.updatedAt > wsEntry.latestUpdatedAt) {
        wsEntry.latestUpdatedAt = s.updatedAt;
      }
      if (s.status === 'waiting_approval' || s.status === 'running') {
        wsEntry.hasAttention = true;
      }

      const list = wsEntry.byProfile.get(s.profileId);
      if (list) {
        list.push(s);
      } else {
        wsEntry.byProfile.set(s.profileId, [s]);
      }
    }

    const groups: WorkspaceGroup[] = [];
    for (const wsEntry of wsMap.values()) {
      const profileGroups: ProfileSessionGroup[] = [];
      for (const [profileId, list] of wsEntry.byProfile.entries()) {
        const sortedSessions = [...list].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
        const latestUpdatedAt = sortedSessions[0]?.updatedAt ?? wsEntry.latestUpdatedAt;
        profileGroups.push({
          profileId,
          profileName: profileNameById.get(profileId) ?? profileId,
          latestUpdatedAt,
          sessions: sortedSessions,
        });
      }
      profileGroups.sort((a, b) => b.latestUpdatedAt.localeCompare(a.latestUpdatedAt));

      groups.push({
        key: wsEntry.key,
        workspacePath: wsEntry.workspacePath,
        label: wsEntry.label,
        latestUpdatedAt: wsEntry.latestUpdatedAt,
        hasAttention: wsEntry.hasAttention,
        profileGroups,
      });
    }

    groups.sort((a, b) => b.latestUpdatedAt.localeCompare(a.latestUpdatedAt));
    return groups;
  }, [sessions, profileNameById]);

  useEffect(() => {
    if (!activeSession) return;
    const wsKey = normalizeWorkspaceKey(activeSession.workspacePath);
    const profKey = `${wsKey}::${activeSession.profileId}`;

    setCollapsedWorkspaces((prev) => {
      if (!prev[wsKey]) return prev;
      const next = { ...prev };
      delete next[wsKey];
      return next;
    });
    setCollapsedProfiles((prev) => {
      if (!prev[profKey]) return prev;
      const next = { ...prev };
      delete next[profKey];
      return next;
    });
  }, [activeSession]);

  const toggleWorkspace = (wsKey: string) => {
    setCollapsedWorkspaces((prev) => ({
      ...prev,
      [wsKey]: !prev[wsKey],
    }));
  };

  const toggleProfileGroup = (profKey: string) => {
    setCollapsedProfiles((prev) => ({
      ...prev,
      [profKey]: !prev[profKey],
    }));
  };

  const handleQuickCreate = async (
    key: string,
    workspacePath: string,
    profileId: string | undefined,
  ) => {
    if (creatingKey !== null || !profileId) return;
    const targetProfile = profiles.find((p) => p.id === profileId);
    if (!targetProfile) return;

    setQuickError(null);
    setCreatingKey(key);
    try {
      await createSession({
        profileId: targetProfile.id,
        workspacePath,
        ...(targetProfile.defaultModelId ? { modelId: targetProfile.defaultModelId } : {}),
        ...(targetProfile.defaultThoughtLevel
          ? { thoughtLevel: targetProfile.defaultThoughtLevel }
          : {}),
        mode: 'auto',
        approvalPolicy: targetProfile.defaultApprovalPolicy,
        source: 'web',
      });
    } catch (err) {
      setQuickError(err instanceof Error ? err.message : String(err));
    } finally {
      setCreatingKey(null);
    }
  };

  return (
    <aside className="flex h-full w-64 shrink-0 flex-col border-r border-[#EAECEF] bg-[#F7F8FA]">
      {/* Sessions section */}
      <div className="flex min-h-0 flex-1 flex-col px-2.5 py-3">
        <div className="mb-2 flex items-center justify-between px-1.5">
          <span className="text-[11px] font-medium tracking-wider text-[#6B7280] uppercase">
            Sessions
          </span>
          <button
            type="button"
            onClick={() => onOpenNewSession()}
            disabled={profiles.length === 0}
            className="flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-[#374151] transition hover:bg-[#EAECEF] hover:text-[#111827] disabled:cursor-not-allowed disabled:opacity-40"
          >
            <MessageSquarePlus className="h-3.5 w-3.5" />
            <span>新建会话</span>
          </button>
        </div>

        {quickError && (
          <div className="mb-2 flex items-start justify-between gap-1.5 rounded-lg border border-[#FECACA] bg-[#FEF2F2] px-2.5 py-1.5 text-[11px] text-[#B91C1C]">
            <span className="min-w-0 flex-1 break-words">{quickError}</span>
            <button
              type="button"
              aria-label="关闭快速创建错误提示"
              onClick={() => setQuickError(null)}
              className="shrink-0 rounded p-0.5 text-[#991B1B] hover:bg-[#FEE2E2]"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        )}

        <div className="flex-1 space-y-1 overflow-y-auto pr-0.5" data-testid="sessions-tree">
          {workspaceGroups.length === 0 ? (
            <div className="px-2 py-3 text-xs text-[#9CA3AF]">暂无会话</div>
          ) : (
            workspaceGroups.map((ws) => {
              const wsExpanded = !collapsedWorkspaces[ws.key];
              return (
                <div key={ws.key} data-testid={`ws-folder-${ws.label}`} className="space-y-0.5">
                  {/* Level 1: Workspace Folder */}
                  <div className="group flex items-center gap-1 rounded-lg px-1.5 py-1 hover:bg-[#EFF1F4]">
                    <button
                      type="button"
                      aria-expanded={wsExpanded}
                      title={ws.workspacePath}
                      onClick={() => toggleWorkspace(ws.key)}
                      className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-xs font-semibold text-[#374151] hover:text-[#111827]"
                    >
                      {wsExpanded ? (
                        <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[#9CA3AF]" />
                      ) : (
                        <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[#9CA3AF]" />
                      )}
                      {wsExpanded ? (
                        <FolderOpen className="h-3.5 w-3.5 shrink-0 text-[#6B7280]" />
                      ) : (
                        <Folder className="h-3.5 w-3.5 shrink-0 text-[#6B7280]" />
                      )}
                      <span className="truncate">{ws.label}</span>
                      {ws.hasAttention && (
                        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500" />
                      )}
                    </button>
                    <button
                      type="button"
                      aria-label={`在 ${ws.label} 新建会话`}
                      title={`在 ${ws.label} 直接新建对话`}
                      disabled={profiles.length === 0 || creatingKey !== null}
                      onClick={() => {
                        const sameWsActiveProfileId =
                          activeSession &&
                          normalizeWorkspaceKey(activeSession.workspacePath) === ws.key
                            ? activeSession.profileId
                            : undefined;
                        const targetPid =
                          sameWsActiveProfileId ??
                          ws.profileGroups[0]?.profileId ??
                          displayProfileId ??
                          profiles[0]?.id;
                        void handleQuickCreate(`ws:${ws.key}`, ws.workspacePath, targetPid);
                      }}
                      className={`rounded p-0.5 text-[#9CA3AF] transition hover:bg-[#E5E7EB] hover:text-[#111827] focus:opacity-100 disabled:cursor-not-allowed ${
                        creatingKey === `ws:${ws.key}`
                          ? 'opacity-100'
                          : 'opacity-0 group-hover:opacity-100 disabled:hidden'
                      }`}
                    >
                      {creatingKey === `ws:${ws.key}` ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Plus className="h-3.5 w-3.5" />
                      )}
                    </button>
                  </div>

                  {/* Level 2: Profile Subfolders under this Workspace */}
                  {wsExpanded && (
                    <div className="ml-3 space-y-0.5 border-l border-[#E5E7EB] pl-2">
                      {ws.profileGroups.map((pg) => {
                        const profKey = `${ws.key}::${pg.profileId}`;
                        const profExpanded = !collapsedProfiles[profKey];
                        return (
                          <div
                            key={pg.profileId}
                            data-testid={`profile-folder-${ws.label}-${pg.profileId}`}
                            className="space-y-0.5"
                          >
                            <div className="group flex items-center gap-1 rounded-md px-1.5 py-1 hover:bg-[#EFF1F4]">
                              <button
                                type="button"
                                aria-expanded={profExpanded}
                                title={`Profile: ${pg.profileName} (${pg.profileId})`}
                                onClick={() => toggleProfileGroup(profKey)}
                                className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-[11px] font-medium text-[#4B5563] hover:text-[#111827]"
                              >
                                {profExpanded ? (
                                  <ChevronDown className="h-3 w-3 shrink-0 text-[#9CA3AF]" />
                                ) : (
                                  <ChevronRight className="h-3 w-3 shrink-0 text-[#9CA3AF]" />
                                )}
                                <Layers className="h-3 w-3 shrink-0 text-[#6B7280]" />
                                <span className="truncate">{pg.profileName}</span>
                                <span className="shrink-0 rounded bg-[#EAECEF] px-1 py-0 text-[10px] text-[#6B7280] tabular-nums">
                                  {pg.sessions.length}
                                </span>
                              </button>
                              <button
                                type="button"
                                aria-label={`在 ${ws.label} 使用 ${pg.profileName} 新建会话`}
                                title={`使用 ${pg.profileName} 直接新建对话`}
                                disabled={profiles.length === 0 || creatingKey !== null}
                                onClick={() =>
                                  void handleQuickCreate(
                                    `prof:${ws.key}::${pg.profileId}`,
                                    ws.workspacePath,
                                    pg.profileId,
                                  )
                                }
                                className={`rounded p-0.5 text-[#9CA3AF] transition hover:bg-[#E5E7EB] hover:text-[#111827] focus:opacity-100 disabled:cursor-not-allowed ${
                                  creatingKey === `prof:${ws.key}::${pg.profileId}`
                                    ? 'opacity-100'
                                    : 'opacity-0 group-hover:opacity-100 disabled:hidden'
                                }`}
                              >
                                {creatingKey === `prof:${ws.key}::${pg.profileId}` ? (
                                  <Loader2 className="h-3 w-3 animate-spin" />
                                ) : (
                                  <Plus className="h-3 w-3" />
                                )}
                              </button>
                            </div>

                            {/* Level 3: Sessions for this Profile in this Workspace */}
                            {profExpanded && (
                              <div className="ml-2.5 space-y-0.5 border-l border-[#EAECEF] pl-1.5">
                                {pg.sessions.map((s) => {
                                  const active = s.id === activeSessionId;
                                  const badge = getSessionStatusBadge(s.status);
                                  const rawTitle = s.title.trim();
                                  const hasCustomTitle =
                                    rawTitle.length > 0 &&
                                    rawTitle !== ws.label &&
                                    rawTitle !== s.workspacePath.trim();
                                  const displayTitle = hasCustomTitle
                                    ? rawTitle
                                    : `新会话 · ${formatShortTime(s.updatedAt)}`;

                                  return (
                                    <button
                                      key={s.id}
                                      type="button"
                                      title={rawTitle || s.workspacePath}
                                      onClick={() => void selectSession(s.id)}
                                      className={`flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition ${
                                        active
                                          ? 'bg-white text-[#111827] shadow-[0_1px_2px_rgba(0,0,0,0.05)] ring-1 ring-[#E5E7EB]'
                                          : 'text-[#4B5563] hover:bg-[#EFF1F4] hover:text-[#111827]'
                                      }`}
                                    >
                                      <div className="flex min-w-0 flex-1 items-center gap-1.5">
                                        <span
                                          className={`h-1.5 w-1.5 shrink-0 rounded-full ${badge.dotClass}`}
                                        />
                                        <span className="truncate font-medium">{displayTitle}</span>
                                      </div>
                                      {s.status !== 'idle' && (
                                        <span
                                          className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${badge.badgeClass}`}
                                        >
                                          {badge.label}
                                        </span>
                                      )}
                                    </button>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      </div>

      {/* Footer: Single Settings icon button */}
      <div className="border-t border-[#EAECEF] px-3 py-2">
        <button
          type="button"
          aria-label="Profile 设置"
          title="Profile 设置"
          onClick={() => onOpenProfileSettings(displayProfileId)}
          className="flex h-8 w-8 items-center justify-center rounded-lg text-[#6B7280] transition hover:bg-[#EAECEF] hover:text-[#111827]"
        >
          <Settings className="h-4 w-4" />
        </button>
      </div>
    </aside>
  );
}
