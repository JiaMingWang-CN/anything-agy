import { z } from 'zod';

export const PROFILE_ID_REGEX = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const PLUGIN_NAME_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export const AuthModeSchema = z.enum(['oauth', 'gemini_api_key']);
export type AuthMode = z.infer<typeof AuthModeSchema>;

export const ApprovalPolicySchema = z.enum(['interactive', 'auto_deny', 'auto_allow']);
export type ApprovalPolicy = z.infer<typeof ApprovalPolicySchema>;

export const AgentModeSchema = z.enum(['', 'default', 'accept-edits', 'auto', 'plan']);
export type AgentMode = z.infer<typeof AgentModeSchema>;

export const ThoughtLevelSchema = z.enum(['low', 'medium', 'high', 'xhigh', 'max']);
export type ThoughtLevel = z.infer<typeof ThoughtLevelSchema>;

export const ToolPermissionSchema = z.enum([
  'request-review',
  'proceed-in-sandbox',
  'always-proceed',
  'strict',
]);
export type ToolPermission = z.infer<typeof ToolPermissionSchema>;

export const SessionStatusSchema = z.enum([
  'idle',
  'running',
  'waiting_approval',
  'error',
  'closed',
]);
export type SessionStatus = z.infer<typeof SessionStatusSchema>;

export const ApprovalStatusSchema = z.enum([
  'pending',
  'allowed',
  'denied',
  'timed_out',
  'cancelled',
]);
export type ApprovalStatus = z.infer<typeof ApprovalStatusSchema>;

export interface ProfileMeta {
  id: string;
  name: string;
  description: string;
  defaultModelId?: string;
  defaultThoughtLevel?: ThoughtLevel;
  defaultApprovalPolicy: ApprovalPolicy;
  authMode: AuthMode;
  includeDefaultCustomizations: boolean;
  configRevision: number;
  createdAt: string;
  updatedAt: string;
}

export interface ProfileView extends ProfileMeta {
  hasApiKey: boolean;
  runtimeStatus?: 'stopped' | 'running' | 'restart_pending';
}

export const ProfileSettingsPatchSchema = z.object({
  agentMode: AgentModeSchema.optional(),
  toolPermission: ToolPermissionSchema.optional(),
  enableTerminalSandbox: z.boolean().optional(),
  allowNonWorkspaceAccess: z.boolean().optional(),
  permissions: z
    .object({
      allow: z.array(z.string()).optional(),
      ask: z.array(z.string()).optional(),
      deny: z.array(z.string()).optional(),
    })
    .optional(),
});

export interface ProfileSettingsPatch {
  agentMode?: AgentMode;
  toolPermission?: ToolPermission;
  enableTerminalSandbox?: boolean;
  allowNonWorkspaceAccess?: boolean;
  permissions?: {
    allow?: string[];
    ask?: string[];
    deny?: string[];
  };
}

export interface PluginSummary {
  name: string;
  displayName?: string;
  version?: string;
  description?: string;
  enabled: boolean;
  path: string;
  hasData: boolean;
}

export interface SessionRecord {
  id: string;
  profileId: string;
  workspacePath: string;
  additionalDirs: string[];
  title: string;
  modelId?: string;
  thoughtLevel?: ThoughtLevel;
  mode?: string;
  approvalPolicy: ApprovalPolicy;
  status: SessionStatus;
  source: 'web' | 'api';
  createdAt: string;
  updatedAt: string;
}

export interface ApprovalOption {
  optionId: string;
  name: string;
  kind: string;
}

export interface ApprovalRecord {
  id: string;
  sessionId: string;
  profileId: string;
  rpcRequestId: string | number;
  toolName: string;
  toolTitle: string;
  toolKind: string;
  rawInput: unknown;
  options: ApprovalOption[];
  status: ApprovalStatus;
  selectedOptionId?: string;
  resolvedBy?: 'user' | 'policy' | 'timeout' | 'system';
  createdAt: string;
  resolvedAt?: string;
}

export interface ModelDiscoveryResult {
  models: Array<{ modelId: string; name: string }>;
  modes: Array<{ id: string; name: string; description?: string }>;
  configOptions: Array<{
    id: string;
    name: string;
    category?: string;
    currentValue?: string;
    options: Array<{ value: string; name: string; description?: string }>;
  }>;
}

export const CreateProfileInputSchema = z.object({
  id: z.string().regex(PROFILE_ID_REGEX, 'Invalid profileId'),
  name: z.string().trim().min(1).max(100),
  description: z.string().max(1000).optional(),
  defaultModelId: z.string().min(1).optional(),
  defaultThoughtLevel: ThoughtLevelSchema.optional(),
  defaultApprovalPolicy: ApprovalPolicySchema.optional(),
  authMode: AuthModeSchema.optional(),
  apiKey: z.string().trim().min(1).optional(),
  includeDefaultCustomizations: z.boolean().optional(),
});
export type CreateProfileInput = z.infer<typeof CreateProfileInputSchema>;

export const UpdateProfileInputSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  description: z.string().max(1000).optional(),
  defaultModelId: z.string().min(1).nullable().optional(),
  defaultThoughtLevel: ThoughtLevelSchema.nullable().optional(),
  defaultApprovalPolicy: ApprovalPolicySchema.optional(),
  authMode: AuthModeSchema.optional(),
  apiKey: z.string().trim().min(1).optional(),
  includeDefaultCustomizations: z.boolean().optional(),
});
export type UpdateProfileInput = z.infer<typeof UpdateProfileInputSchema>;

export const CloneProfileInputSchema = z.object({
  newId: z.string().regex(PROFILE_ID_REGEX, 'Invalid profileId'),
  name: z.string().trim().min(1).max(100),
  includePluginData: z.boolean().optional(),
});
export type CloneProfileInput = z.infer<typeof CloneProfileInputSchema>;

export const PutRulesInputSchema = z.object({
  content: z.string(),
});
export type PutRulesInput = z.infer<typeof PutRulesInputSchema>;

export const PutMcpInputSchema = z
  .object({
    mcpServers: z.record(z.unknown()),
  })
  .passthrough();
export type PutMcpInput = z.infer<typeof PutMcpInputSchema>;

export const SetSecretInputSchema = z.object({
  apiKey: z.string().trim().min(1),
});
export type SetSecretInput = z.infer<typeof SetSecretInputSchema>;

export const ClonePluginInputSchema = z.object({
  pluginName: z.string().trim().min(1),
  overwrite: z.boolean().optional(),
  force: z.boolean().optional(),
});
export type ClonePluginInput = z.infer<typeof ClonePluginInputSchema>;

export const InstallPluginInputSchema = z.object({
  target: z.string().trim().min(1),
  overwrite: z.boolean().optional(),
  force: z.boolean().optional(),
});
export type InstallPluginInput = z.infer<typeof InstallPluginInputSchema>;

export const TogglePluginInputSchema = z.object({
  enabled: z.boolean(),
});
export type TogglePluginInput = z.infer<typeof TogglePluginInputSchema>;

const queryBooleanSchema = z.preprocess((val) => {
  if (val === 'true' || val === true) return true;
  if (val === 'false' || val === false) return false;
  return val;
}, z.boolean());

export const UninstallPluginQuerySchema = z.object({
  purgeData: queryBooleanSchema.optional(),
  force: queryBooleanSchema.optional(),
});
export type UninstallPluginQuery = z.infer<typeof UninstallPluginQuerySchema>;

export const ForceQuerySchema = z.object({
  force: queryBooleanSchema.optional(),
});
export type ForceQuery = z.infer<typeof ForceQuerySchema>;

export const SessionSourceSchema = z.enum(['web', 'api']);
export type SessionSource = z.infer<typeof SessionSourceSchema>;

export const CreateSessionInputSchema = z.object({
  profileId: z.string().regex(PROFILE_ID_REGEX, 'Invalid profileId'),
  workspacePath: z.string().trim().min(1),
  additionalDirs: z.array(z.string().trim().min(1)).optional(),
  title: z.string().trim().max(200).optional(),
  modelId: z.string().trim().min(1).optional(),
  thoughtLevel: ThoughtLevelSchema.optional(),
  mode: z.string().optional(),
  approvalPolicy: ApprovalPolicySchema.optional(),
  source: SessionSourceSchema.optional(),
});
export type CreateSessionInput = z.infer<typeof CreateSessionInputSchema>;

export const ALLOWED_IMAGE_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
] as const;

export const PromptImageSchema = z.object({
  mimeType: z.enum(ALLOWED_IMAGE_MIME_TYPES),
  data: z.string().min(1).max(15_000_000),
  name: z.string().trim().max(255).optional(),
});
export type PromptImage = z.infer<typeof PromptImageSchema>;

export interface WorkspaceContextEntry {
  path: string;
  relativePath: string;
  name: string;
  kind: 'file' | 'directory';
  rootLabel?: string;
}

export interface SlashCommandItem {
  name: string;
  description: string;
  source: 'acp' | 'workspace' | 'profile' | 'plugin' | 'builtin';
  sourceLabel?: string;
  inputHint?: string;
}

export const PromptInputSchema = z
  .object({
    text: z.string().trim().optional().default(''),
    images: z.array(PromptImageSchema).max(8).optional(),
    wait: z.boolean().optional(),
    timeoutMs: z.number().int().min(1).max(600_000).optional(),
    cancelOnDisconnect: z.boolean().optional(),
  })
  .refine((v) => v.text.length > 0 || (v.images !== undefined && v.images.length > 0), {
    message: 'Prompt must include non-empty text or at least one image',
    path: ['text'],
  });
export type PromptInput = z.input<typeof PromptInputSchema>;

export const ResolveApprovalInputSchema = z.object({
  optionId: z.string().min(1),
});
export type ResolveApprovalInput = z.infer<typeof ResolveApprovalInputSchema>;

export const UpdateSessionConfigInputSchema = z.object({
  modelId: z.string().min(1).optional(),
  thoughtLevel: ThoughtLevelSchema.optional(),
  mode: z.string().optional(),
});
export type UpdateSessionConfigInput = z.infer<typeof UpdateSessionConfigInputSchema>;

export const SwitchSessionProfileInputSchema = z.object({
  profileId: z.string().regex(PROFILE_ID_REGEX, 'Invalid profileId'),
});
export type SwitchSessionProfileInput = z.infer<typeof SwitchSessionProfileInputSchema>;

export interface PromptAsyncResult {
  turnId: string;
}

export interface PromptSyncResult {
  turnId: string;
  sessionId: string;
  status: 'completed' | 'running' | 'error' | 'cancelled';
  timedOut?: boolean;
  stopReason?: string;
  finalText: string;
  usage?: Record<string, number>;
  toolCalls: Array<Record<string, unknown>>;
  approvals: ApprovalRecord[];
  pendingApprovals?: ApprovalRecord[];
  error?: string;
}
