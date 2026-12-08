import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  FolderGit2,
  FolderPlus,
  MoreHorizontal,
  PowerOff,
  RotateCw,
  Trash2,
} from 'lucide-react';
import type { ProfileView, SessionRecord } from '@anything-agy/protocol';
import { useWorkbenchStore } from '../store/workbench-store';
import { CustomSelect } from './ui/CustomSelect';

function getWorkspaceBaseName(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (/^[a-zA-Z]:[\\/]?$/.test(trimmed)) {
    return `${trimmed[0]!.toUpperCase()}:\\`;
  }
  const noTrail = trimmed.replace(/[\\/]+$/, '');
  const parts = noTrail.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? (trimmed || '/');
}

function getRuntimeLabel(status?: ProfileView['runtimeStatus']): {
  text: string;
  dotClass: string;
  className: string;
} {
  if (status === 'running') {
    return {
      text: '运行中',
      dotClass: 'bg-emerald-500',
      className: 'bg-[#ECFDF5] text-[#047857] border-[#A7F3D0]',
    };
  }
  if (status === 'restart_pending') {
    return {
      text: '待重启生效',
      dotClass: 'bg-amber-500 animate-pulse',
      className: 'bg-[#FFFBEB] text-[#B45309] border-[#FDE68A]',
    };
  }
  return {
    text: '已停止',
    dotClass: 'bg-[#9CA3AF]',
    className: 'bg-[#F3F4F6] text-[#6B7280] border-[#E5E7EB]',
  };
}

export function ChatHeader() {
  const profiles = useWorkbenchStore((s) => s.profiles);
  const activeProfileId = useWorkbenchStore((s) => s.activeProfileId);
  const sessions = useWorkbenchStore((s) => s.sessions);
  const activeSessionId = useWorkbenchStore((s) => s.activeSessionId);
  const messagesBySession = useWorkbenchStore((s) => s.messagesBySession);
  const modelsByProfile = useWorkbenchStore((s) => s.modelsByProfile);
  const modelsErrorByProfile = useWorkbenchStore((s) => s.modelsErrorByProfile);
  const setActiveProfile = useWorkbenchStore((s) => s.setActiveProfile);
  const switchSessionProfile = useWorkbenchStore((s) => s.switchSessionProfile);
  const fetchModels = useWorkbenchStore((s) => s.fetchModels);
  const restartProfile = useWorkbenchStore((s) => s.restartProfile);
  const closeSession = useWorkbenchStore((s) => s.closeSession);
  const deleteSession = useWorkbenchStore((s) => s.deleteSession);

  const activeSession: SessionRecord | null =
    sessions.find((s) => s.id === activeSessionId) ?? null;
  const targetProfileId = activeSession?.profileId ?? activeProfileId;
  const targetProfile = profiles.find((p) => p.id === targetProfileId) ?? null;

  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [headerError, setHeaderError] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setHeaderError(null);
    setMenuOpen(false);
  }, [activeSession?.id]);

  useEffect(() => {
    if (!menuOpen) return;
    const handleOutside = (ev: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(ev.target as Node)) {
        setMenuOpen(false);
      }
    };
    const handleEsc = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        setMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('keydown', handleEsc);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('keydown', handleEsc);
    };
  }, [menuOpen]);

  useEffect(() => {
    if (
      targetProfileId &&
      !modelsByProfile[targetProfileId] &&
      !modelsErrorByProfile[targetProfileId]
    ) {
      void fetchModels(targetProfileId);
    }
  }, [targetProfileId, modelsByProfile, modelsErrorByProfile, fetchModels]);

  const runtimeBadge = getRuntimeLabel(targetProfile?.runtimeStatus);
  const isTurnBusy =
    activeSession?.status === 'running' || activeSession?.status === 'waiting_approval';
  const hasConversation = activeSession
    ? (messagesBySession[activeSession.id] ?? []).some((ev) => ev.eventType === 'user_message')
    : false;
  const showRestartBanner = targetProfile?.runtimeStatus === 'restart_pending';

  if (!activeSession && !showRestartBanner && !headerError) {
    return null;
  }

  const handleProfileSwitch = async (nextProfileId: string) => {
    if (!nextProfileId) return;
    if (activeSession) {
      if (activeSession.profileId === nextProfileId) {
        return;
      }
      setHeaderError(null);
      setBusyAction('switch-profile');
      try {
        await switchSessionProfile(activeSession.id, nextProfileId);
      } catch (err) {
        setHeaderError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyAction(null);
      }
      return;
    }
    setActiveProfile(nextProfileId);
  };

  const handleRestart = async () => {
    if (!targetProfile) return;
    setHeaderError(null);
    setBusyAction('restart');
    try {
      await restartProfile(targetProfile.id);
    } catch (err) {
      setHeaderError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleCloseSession = async () => {
    if (!activeSession) return;
    setMenuOpen(false);
    setHeaderError(null);
    setBusyAction('close');
    try {
      const isBusy =
        activeSession.status === 'running' || activeSession.status === 'waiting_approval';
      await closeSession(activeSession.id, isBusy ? { force: true } : undefined);
    } catch (err) {
      setHeaderError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleDeleteSession = async () => {
    if (!activeSession) return;
    setMenuOpen(false);
    setHeaderError(null);
    setBusyAction('delete');
    try {
      const isBusy =
        activeSession.status === 'running' || activeSession.status === 'waiting_approval';
      await deleteSession(activeSession.id, isBusy ? { force: true } : undefined);
    } catch (err) {
      setHeaderError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const profileOptions = profiles.map((p) => ({
    value: p.id,
    label: p.name,
    description: hasConversation
      ? p.id === targetProfile?.id
        ? `当前 Profile · 隔离:${p.id}`
        : `复制到此 Profile 继续 · 隔离:${p.id}`
      : `隔离:${p.id}`,
  }));

  return (
    <header className="relative z-30 shrink-0 border-b border-[#EAECEF] bg-white/95 backdrop-blur-xs">
      {activeSession && (
        <div className="flex items-center justify-between gap-3 px-5 py-2">
          {/* Left: Workspace + Session Profile Switcher */}
          <div className="flex min-w-0 items-center gap-2 text-xs">
            <div className="flex min-w-0 items-center gap-1.5">
              <FolderGit2 className="h-3.5 w-3.5 shrink-0 text-[#6B7280]" />
              <span
                title={activeSession.workspacePath}
                className="max-w-[220px] truncate font-medium text-[#111827]"
              >
                {getWorkspaceBaseName(activeSession.workspacePath)}
              </span>
              {activeSession.additionalDirs.length > 0 && (
                <span
                  title={`附加目录:\n${activeSession.additionalDirs.join('\n')}`}
                  className="inline-flex shrink-0 items-center gap-0.5 rounded-md border border-[#E5E7EB] bg-[#F9FAFB] px-1.5 py-0.5 text-[10px] text-[#6B7280]"
                >
                  <FolderPlus className="h-2.5 w-2.5" />+{activeSession.additionalDirs.length}
                </span>
              )}
            </div>

            <span className="text-[#D1D5DB]">/</span>

            <div
              className="flex items-center gap-1.5"
              title={
                isTurnBusy
                  ? '当前回复进行中，完成后可切换 Profile'
                  : hasConversation
                    ? '切换将复制当前会话到目标 Profile 继续运行（保留原会话）'
                    : targetProfile
                      ? `物理隔离目录：~/.anything-agy/profiles/${targetProfile.id}/`
                      : undefined
              }
            >
              {profiles.length > 0 ? (
                <CustomSelect
                  id="chat-header-profile"
                  ariaLabel="Profile"
                  variant="ghost"
                  disabled={busyAction !== null || isTurnBusy}
                  value={targetProfile?.id ?? ''}
                  options={profileOptions}
                  onChange={(val) => void handleProfileSwitch(val)}
                />
              ) : (
                <span className="font-medium text-[#9CA3AF]">未选择</span>
              )}
              {targetProfile && (
                <span
                  title={`物理隔离目录：~/.anything-agy/profiles/${targetProfile.id}/`}
                  className={`inline-flex shrink-0 items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] font-medium ${runtimeBadge.className}`}
                >
                  <span className={`h-1.5 w-1.5 rounded-full ${runtimeBadge.dotClass}`} />
                  {runtimeBadge.text}
                </span>
              )}
            </div>
          </div>

          {/* Right: Session actions overflow menu */}
          <div ref={menuRef} className="relative flex shrink-0 items-center">
            <button
              type="button"
              aria-label="会话操作"
              aria-expanded={menuOpen}
              aria-haspopup="menu"
              onClick={() => setMenuOpen((v) => !v)}
              className={`flex h-7 w-7 items-center justify-center rounded-lg border border-transparent text-[#6B7280] transition hover:bg-[#F3F4F6] hover:text-[#111827] ${
                menuOpen ? 'bg-[#F3F4F6] text-[#111827]' : ''
              }`}
            >
              <MoreHorizontal className="h-4 w-4" />
            </button>

            {menuOpen && (
              <div
                role="menu"
                aria-label="会话操作菜单"
                className="agy-popover absolute top-full right-0 z-50 mt-1.5 w-44 rounded-xl border border-[#E5E7EB] bg-white p-1 shadow-[0_12px_28px_rgba(15,23,42,0.12)]"
              >
                <button
                  type="button"
                  role="menuitem"
                  disabled={busyAction !== null || activeSession.status === 'closed'}
                  onClick={() => void handleCloseSession()}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-[#374151] transition hover:bg-[#F3F4F6] hover:text-[#111827] disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <PowerOff className="h-3.5 w-3.5 text-[#6B7280]" />
                  <span>软关闭会话</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  disabled={busyAction !== null}
                  onClick={() => void handleDeleteSession()}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-[#B91C1C] transition hover:bg-[#FEF2F2] disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>删除会话</span>
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* restart_pending banner */}
      {showRestartBanner && targetProfile && (
        <div
          data-testid="restart-pending-banner"
          className="flex items-center justify-between border-t border-[#FDE68A] bg-[#FFFBEB] px-5 py-2 text-xs text-[#92400E]"
        >
          <span className="flex items-center gap-2">
            <AlertTriangle className="h-3.5 w-3.5 text-[#D97706]" />
            <span>
              Profile「{targetProfile.name}」配置已更新，将在空闲后或重启运行时生效。
            </span>
          </span>
          <button
            type="button"
            disabled={busyAction !== null}
            onClick={() => void handleRestart()}
            className="inline-flex items-center gap-1 rounded-lg border border-[#F59E0B] bg-white px-2.5 py-1 font-medium text-[#B45309] transition hover:bg-[#FEF3C7] disabled:opacity-50"
          >
            <RotateCw className="h-3 w-3" />
            立即重启
          </button>
        </div>
      )}

      {headerError && (
        <div className="border-t border-[#FECACA] bg-[#FEF2F2] px-5 py-1.5 text-xs text-[#B91C1C]">
          {headerError}
        </div>
      )}
    </header>
  );
}
