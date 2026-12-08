import { useEffect, useRef, useState } from 'react';
import { AntigravityWelcome } from './components/AntigravityWelcome';
import { ApprovalQueueBar } from './components/ApprovalQueueBar';
import { AuthGateModal } from './components/AuthGateModal';
import { ChatHeader } from './components/ChatHeader';
import { MessageStream } from './components/MessageStream';
import { ProfileSettingsDrawer } from './components/ProfileSettingsDrawer';
import { PromptComposer } from './components/PromptComposer';
import { Sidebar, type NewSessionPreset } from './components/Sidebar';
import { WorkspacePickerModal } from './components/WorkspacePickerModal';
import {
  defaultWorkbenchStore,
  useWorkbenchClient,
  useWorkbenchStore,
  WorkbenchStoreProvider,
  type WorkbenchStore,
} from './store/workbench-store';

function WorkbenchShell() {
  const client = useWorkbenchClient();
  const initialize = useWorkbenchStore((s) => s.initialize);
  const initialized = useWorkbenchStore((s) => s.initialized);
  const disposeStreams = useWorkbenchStore((s) => s.disposeStreams);
  const health = useWorkbenchStore((s) => s.health);
  const profiles = useWorkbenchStore((s) => s.profiles);
  const activeProfileId = useWorkbenchStore((s) => s.activeProfileId);
  const sessions = useWorkbenchStore((s) => s.sessions);
  const activeSessionId = useWorkbenchStore((s) => s.activeSessionId);
  const createSession = useWorkbenchStore((s) => s.createSession);
  const error = useWorkbenchStore((s) => s.error);
  const clearError = useWorkbenchStore((s) => s.clearError);

  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsProfileId, setSettingsProfileId] = useState<string | null>(null);
  const [pickingWelcomeDir, setPickingWelcomeDir] = useState(false);
  const [welcomeError, setWelcomeError] = useState<string | null>(null);
  const welcomePickerAbortRef = useRef<AbortController | null>(null);
  const [workspacePickerState, setWorkspacePickerState] = useState<{
    open: boolean;
    workspacePath?: string;
    profileId?: string;
  }>({ open: false });

  const openProfileSettings = (pid: string | null) => {
    setSettingsProfileId(pid ?? activeProfileId ?? profiles[0]?.id ?? null);
    setSettingsOpen(true);
  };

  const openNewSession = (preset?: NewSessionPreset) => {
    setWorkspacePickerState({
      open: true,
      workspacePath: preset?.workspacePath,
      profileId: preset?.profileId,
    });
  };

  useEffect(() => {
    void initialize();
    return () => {
      welcomePickerAbortRef.current?.abort();
      welcomePickerAbortRef.current = null;
      disposeStreams();
    };
  }, [initialize, disposeStreams]);

  const activeProfile = profiles.find((p) => p.id === activeProfileId) ?? null;
  const activeSession = sessions.find((s) => s.id === activeSessionId) ?? null;
  const directoryPickerMode = health?.directoryPickerMode ?? 'native';
  const bannerError = error ?? welcomeError;

  const handleStartNewConversationFromWelcome = async () => {
    const targetProfile = activeProfile ?? profiles[0] ?? null;
    if (!targetProfile) {
      openProfileSettings(null);
      return;
    }

    if (directoryPickerMode === 'browse') {
      openNewSession({ profileId: targetProfile.id });
      return;
    }

    if (pickingWelcomeDir) {
      return;
    }

    const abortController = new AbortController();
    welcomePickerAbortRef.current = abortController;
    setWelcomeError(null);
    setPickingWelcomeDir(true);
    try {
      let res: { path: string | null; cancelled: boolean };
      try {
        res = await client.pickDirectory(
          { title: '选择工作区目录' },
          { signal: abortController.signal },
        );
      } catch (err) {
        if (!abortController.signal.aborted) {
          setWelcomeError(
            `系统文件夹选择框打开失败，已切换为内置目录浏览：${err instanceof Error ? err.message : String(err)}`,
          );
          openNewSession({ profileId: targetProfile.id });
        }
        return;
      }

      if (abortController.signal.aborted || res.cancelled || !res.path) {
        return;
      }

      try {
        await createSession({
          profileId: targetProfile.id,
          workspacePath: res.path,
          ...(targetProfile.defaultModelId ? { modelId: targetProfile.defaultModelId } : {}),
          ...(targetProfile.defaultThoughtLevel
            ? { thoughtLevel: targetProfile.defaultThoughtLevel }
            : {}),
          mode: 'auto',
          approvalPolicy: targetProfile.defaultApprovalPolicy,
          source: 'web',
        });
        if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
          window.requestAnimationFrame(() => {
            const selector = document.getElementById('chat-header-profile');
            if (selector instanceof HTMLElement) {
              selector.focus();
            }
          });
        }
      } catch (err) {
        setWelcomeError(err instanceof Error ? err.message : String(err));
        openNewSession({
          profileId: targetProfile.id,
          workspacePath: res.path,
        });
      }
    } finally {
      if (welcomePickerAbortRef.current === abortController) {
        welcomePickerAbortRef.current = null;
        setPickingWelcomeDir(false);
      }
    }
  };

  return (
    <div className="flex h-screen w-screen overflow-hidden bg-white text-[#1F2328]">
      <Sidebar
        onOpenProfileSettings={openProfileSettings}
        onOpenNewSession={openNewSession}
      />

      <main className="relative flex min-w-0 flex-1 flex-col overflow-hidden bg-white">
        <ApprovalQueueBar />

        <ChatHeader />

        {bannerError && (
          <div className="mx-auto mt-3 flex w-full max-w-[1040px] shrink-0 items-center justify-between rounded-xl border border-[#FECACA] bg-[#FEF2F2] px-4 py-2.5 text-xs text-[#B91C1C]">
            <span>{bannerError}</span>
            <button
              type="button"
              onClick={() => {
                clearError();
                setWelcomeError(null);
              }}
              className="ml-4 font-medium text-[#991B1B] underline hover:text-[#7F1D1D]"
            >
              关闭
            </button>
          </div>
        )}

        {activeSession ? (
          <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
            <MessageStream sessionId={activeSession.id} sessionStatus={activeSession.status} />
            <PromptComposer session={activeSession} />
          </div>
        ) : (
          <AntigravityWelcome
            hasProfile={Boolean(activeProfile ?? profiles[0])}
            ready={initialized}
            busy={pickingWelcomeDir}
            onStartNewConversation={() => void handleStartNewConversationFromWelcome()}
            onCreateFirstProfile={() => openProfileSettings(null)}
          />
        )}
      </main>

      <AuthGateModal />

      <WorkspacePickerModal
        open={workspacePickerState.open}
        initialWorkspacePath={workspacePickerState.workspacePath}
        initialProfileId={workspacePickerState.profileId}
        onClose={() => setWorkspacePickerState({ open: false })}
      />

      <ProfileSettingsDrawer
        open={settingsOpen}
        profileId={settingsProfileId}
        onClose={() => {
          setSettingsOpen(false);
          setSettingsProfileId(null);
        }}
        onSelectProfile={(pid) => setSettingsProfileId(pid)}
      />
    </div>
  );
}

export function App({ store = defaultWorkbenchStore }: { store?: WorkbenchStore }) {
  return (
    <WorkbenchStoreProvider store={store}>
      <WorkbenchShell />
    </WorkbenchStoreProvider>
  );
}

export default App;
