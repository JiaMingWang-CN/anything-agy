import { useState, type FormEvent } from 'react';
import { KeyRound, ShieldAlert } from 'lucide-react';
import { useWorkbenchStore } from '../store/workbench-store';

export function AuthGateModal() {
  const authRequired = useWorkbenchStore((s) => s.authRequired);
  const authToken = useWorkbenchStore((s) => s.authToken);
  const authError = useWorkbenchStore((s) => s.authError);
  const loading = useWorkbenchStore((s) => s.loading);
  const submitAuthToken = useWorkbenchStore((s) => s.submitAuthToken);

  const [tokenInput, setTokenInput] = useState('');

  if (!authRequired || authToken) {
    return null;
  }

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const ok = await submitAuthToken(tokenInput);
    if (ok) {
      setTokenInput('');
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#111827]/25 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-labelledby="auth-gate-title"
    >
      <div className="agy-popover w-full max-w-md rounded-2xl border border-[#E5E7EB] bg-white p-6 shadow-[0_20px_50px_rgba(15,23,42,0.12)]">
        <div className="mb-4 flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl border border-[#E5E7EB] bg-[#F7F8FA] text-[#111827]">
            <KeyRound className="h-5 w-5" />
          </div>
          <div>
            <h2 id="auth-gate-title" className="text-base font-semibold text-[#111827]">
              访问认证
            </h2>
            <p className="text-xs text-[#6B7280]">
              本地守护服务已启用静态 Bearer Token 鉴权
            </p>
          </div>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
          <div>
            <label
              htmlFor="auth-bearer-token"
              className="mb-1.5 block text-xs font-medium text-[#374151]"
            >
              Bearer Token
            </label>
            <input
              id="auth-bearer-token"
              type="password"
              autoFocus
              value={tokenInput}
              onChange={(e) => setTokenInput(e.target.value)}
              placeholder="输入 AGY_WORKBENCH_TOKEN 或配置的访问令牌"
              className="w-full rounded-xl border border-[#E5E7EB] bg-[#F9FAFB] px-3 py-2 text-sm text-[#1F2328] placeholder:text-[#9CA3AF] focus:border-[#111827] focus:bg-white focus:outline-none"
            />
          </div>

          {authError && (
            <div className="flex items-start gap-2 rounded-xl border border-[#FECACA] bg-[#FEF2F2] px-3 py-2 text-xs text-[#B91C1C]">
              <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-[#DC2626]" />
              <span>{authError}</span>
            </div>
          )}

          <button
            type="submit"
            disabled={loading}
            className="w-full rounded-xl bg-[#111827] px-4 py-2.5 text-sm font-medium text-white transition hover:bg-[#1F2937] disabled:cursor-not-allowed disabled:opacity-50"
          >
            {loading ? '正在验证...' : '验证并进入'}
          </button>
        </form>
      </div>
    </div>
  );
}
