import { describe, expect, it } from 'vitest';
import {
  AppError,
  ClonePluginInputSchema,
  CloneProfileInputSchema,
  CreateProfileInputSchema,
  CreateSessionInputSchema,
  ForceQuerySchema,
  InstallPluginInputSchema,
  PLUGIN_NAME_REGEX,
  PROFILE_ID_REGEX,
  ProfileSettingsPatchSchema,
  PromptInputSchema,
  PutMcpInputSchema,
  PutRulesInputSchema,
  ResolveApprovalInputSchema,
  SetSecretInputSchema,
  TogglePluginInputSchema,
  UninstallPluginQuerySchema,
  UpdateProfileInputSchema,
  UpdateSessionConfigInputSchema,
  formatSseFrame,
  type ErrorCode,
} from '@anything-agy/protocol';

describe('@anything-agy/protocol', () => {
  it('maps all ErrorCode values to expected HTTP status codes', () => {
    const expected: Record<ErrorCode, number> = {
      VALIDATION_ERROR: 400,
      NOT_FOUND: 404,
      CONFLICT: 409,
      UNAUTHORIZED: 401,
      FORBIDDEN: 403,
      TIMEOUT: 504,
      RUNTIME_ERROR: 502,
      INTERNAL_ERROR: 500,
    };

    for (const [code, statusCode] of Object.entries(expected) as Array<[ErrorCode, number]>) {
      const err = new AppError(code, `msg-${code}`, { field: 'x' });
      expect(err).toBeInstanceOf(Error);
      expect(err).toBeInstanceOf(AppError);
      expect(err.code).toBe(code);
      expect(err.statusCode).toBe(statusCode);
      expect(err.details).toEqual({ field: 'x' });
    }
  });

  it('formats session and global SSE frames accurately', () => {
    const sessionFrame = formatSseFrame({
      id: 42,
      event: 'agent_message_chunk',
      data: { seq: 42, sessionId: 's1', eventType: 'agent_message_chunk', payload: { text: 'hi' }, createdAt: '2026-01-01T00:00:00Z' },
    });
    expect(sessionFrame).toBe(
      'id: 42\nevent: agent_message_chunk\ndata: {"seq":42,"sessionId":"s1","eventType":"agent_message_chunk","payload":{"text":"hi"},"createdAt":"2026-01-01T00:00:00Z"}\n\n',
    );

    const globalFrame = formatSseFrame({
      event: 'profile_status',
      data: { type: 'profile_status', profileId: 'dev', status: 'running' },
    });
    expect(globalFrame).toBe(
      'event: profile_status\ndata: {"type":"profile_status","profileId":"dev","status":"running"}\n\n',
    );
  });

  it('validates regexes and input schemas', () => {
    expect(PROFILE_ID_REGEX.test('dev-1_ok')).toBe(true);
    expect(PROFILE_ID_REGEX.test('../bad')).toBe(false);
    expect(PLUGIN_NAME_REGEX.test('memloom-v1.0_beta')).toBe(true);
    expect(PLUGIN_NAME_REGEX.test('-123')).toBe(false);

    expect(CreateProfileInputSchema.safeParse({ id: 'dev', name: 'Dev' }).success).toBe(true);
    expect(UpdateProfileInputSchema.safeParse({ authMode: 'gemini_api_key', apiKey: 'k' }).success).toBe(true);
    expect(CloneProfileInputSchema.safeParse({ newId: 'dev2', name: 'Dev 2' }).success).toBe(true);
    expect(PutRulesInputSchema.safeParse({ content: '# rules' }).success).toBe(true);
    expect(PutMcpInputSchema.safeParse({ mcpServers: {} }).success).toBe(true);
    expect(PutMcpInputSchema.safeParse({ foo: 'bar' }).success).toBe(false);
    expect(ProfileSettingsPatchSchema.safeParse({ agentMode: 'auto' }).success).toBe(true);
    expect(SetSecretInputSchema.safeParse({ apiKey: 'secret' }).success).toBe(true);
    expect(ClonePluginInputSchema.safeParse({ pluginName: 'memloom' }).success).toBe(true);
    expect(InstallPluginInputSchema.safeParse({ target: 'memloom' }).success).toBe(true);
    expect(TogglePluginInputSchema.safeParse({ enabled: false }).success).toBe(true);
    expect(UninstallPluginQuerySchema.parse({ purgeData: 'true', force: 'false' })).toEqual({
      purgeData: true,
      force: false,
    });
    expect(ForceQuerySchema.parse({ force: 'true' })).toEqual({ force: true });
    expect(CreateSessionInputSchema.safeParse({ profileId: 'dev', workspacePath: 'C:\\repo' }).success).toBe(true);
    expect(PromptInputSchema.safeParse({ text: 'hello', wait: true, timeoutMs: 600_000 }).success).toBe(true);
    expect(PromptInputSchema.safeParse({ text: 'hello', timeoutMs: 600_001 }).success).toBe(false);
    expect(ResolveApprovalInputSchema.safeParse({ optionId: 'allow_once' }).success).toBe(true);
    expect(UpdateSessionConfigInputSchema.safeParse({ thoughtLevel: 'high' }).success).toBe(true);
  });
});
