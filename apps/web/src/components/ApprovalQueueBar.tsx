import { useState } from 'react';
import { ArrowRight, ShieldAlert } from 'lucide-react';
import { useWorkbenchStore } from '../store/workbench-store';

export function ApprovalQueueBar() {
  const pendingApprovals = useWorkbenchStore((s) => s.pendingApprovals);
  const sessions = useWorkbenchStore((s) => s.sessions);
  const activeSessionId = useWorkbenchStore((s) => s.activeSessionId);
  const selectSession = useWorkbenchStore((s) => s.selectSession);
  const resolveApproval = useWorkbenchStore((s) => s.resolveApproval);

  const [resolvingId, setResolvingId] = useState<string | null>(null);
  const [resolveErr, setResolveErr] = useState<string | null>(null);

  if (pendingApprovals.length === 0) {
    return null;
  }

  const handleResolve = async (approvalId: string, optionId: string) => {
    setResolveErr(null);
    setResolvingId(approvalId);
    try {
      await resolveApproval(approvalId, optionId);
    } catch (err) {
      setResolveErr(err instanceof Error ? err.message : String(err));
    } finally {
      setResolvingId(null);
    }
  };

  return (
    <section
      data-testid="approval-queue-bar"
      aria-label="全局待审批队列"
      className="shrink-0 border-b border-[#FDE68A] bg-[#FFFBEB] px-5 py-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs font-medium text-[#92400E]">
          <ShieldAlert className="h-4 w-4 text-[#D97706]" />
          <span>全局待审批队列</span>
          <span className="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-[#F59E0B] px-1.5 text-[11px] font-semibold text-white">
            {pendingApprovals.length}
          </span>
        </div>
        {resolveErr && <span className="text-[11px] text-[#DC2626]">{resolveErr}</span>}
      </div>

      <div className="mt-2 space-y-1.5">
        {pendingApprovals.map((approval) => {
          const session = sessions.find((s) => s.id === approval.sessionId);
          const isCurrent = approval.sessionId === activeSessionId;
          const isResolving = resolvingId === approval.id;

          return (
            <div
              key={approval.id}
              className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#FDE68A] bg-white px-3 py-2 text-xs shadow-[0_1px_2px_rgba(0,0,0,0.03)]"
            >
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span className="rounded-md bg-[#FEF3C7] px-1.5 py-0.5 font-mono text-[10px] font-medium text-[#B45309]">
                  {approval.profileId}
                </span>
                <span className="truncate font-medium text-[#111827]">
                  {session?.title || approval.sessionId}
                </span>
                {session?.source === 'api' && (
                  <span className="rounded-md border border-[#E9D5FF] bg-[#FAF5FF] px-1.5 py-0.5 text-[10px] font-medium text-[#7E22CE]">
                    API / Hermes
                  </span>
                )}
                {!isCurrent && (
                  <span className="text-[11px] text-[#B45309]">（后台会话）</span>
                )}
                <span className="text-[#D1D5DB]">·</span>
                <span className="rounded bg-[#F3F4F6] px-1.5 py-0.5 font-mono text-[11px] text-[#1F2328]">
                  {approval.toolName}
                </span>
                <span className="truncate text-[#4B5563]">{approval.toolTitle}</span>
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                {!isCurrent && (
                  <button
                    type="button"
                    onClick={() => void selectSession(approval.sessionId)}
                    className="inline-flex items-center gap-1 rounded-lg border border-[#E5E7EB] bg-[#F9FAFB] px-2.5 py-1 text-[11px] font-medium text-[#374151] transition hover:bg-[#F3F4F6] hover:text-[#111827]"
                  >
                    <span>切换查看</span>
                    <ArrowRight className="h-3 w-3" />
                  </button>
                )}
                {approval.options.map((opt) => {
                  const isReject = opt.kind.includes('reject') || opt.optionId.includes('deny');
                  return (
                    <button
                      key={opt.optionId}
                      type="button"
                      disabled={isResolving}
                      onClick={() => void handleResolve(approval.id, opt.optionId)}
                      className={`rounded-lg px-2.5 py-1 text-[11px] font-medium transition disabled:opacity-50 ${
                        isReject
                          ? 'border border-[#FECACA] bg-[#FEF2F2] text-[#B91C1C] hover:bg-[#FEE2E2]'
                          : 'bg-[#111827] text-white hover:bg-[#1F2937]'
                      }`}
                    >
                      {opt.name}
                    </button>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
