import type { FastifyInstance } from 'fastify';
import {
  ClonePluginInputSchema,
  CloneProfileInputSchema,
  CreateProfileInputSchema,
  ForceQuerySchema,
  InstallPluginInputSchema,
  ProfileSettingsPatchSchema,
  PutMcpInputSchema,
  PutRulesInputSchema,
  SetSecretInputSchema,
  TogglePluginInputSchema,
  UninstallPluginQuerySchema,
  UpdateProfileInputSchema,
} from '@anything-agy/protocol';
import type { WorkbenchEngine } from '@anything-agy/core';

export function registerProfileRoutes(app: FastifyInstance, engine: WorkbenchEngine): void {
  app.get('/api/v1/profiles', async () => {
    const profiles = await engine.listProfilesWithStatus();
    return { profiles };
  });

  app.post('/api/v1/profiles', async (request, reply) => {
    const body = CreateProfileInputSchema.parse(request.body);
    const created = await engine.profiles.createProfile(body);
    const profile = await engine.getProfileWithStatus(created.id);
    return reply.code(201).send({ profile });
  });

  app.get('/api/v1/profiles/:id', async (request) => {
    const { id } = request.params as { id: string };
    const profile = await engine.getProfileWithStatus(id);
    return { profile };
  });

  app.patch('/api/v1/profiles/:id', async (request) => {
    const { id } = request.params as { id: string };
    const body = UpdateProfileInputSchema.parse(request.body);
    await engine.profiles.updateProfile(id, body);
    const profile = await engine.getProfileWithStatus(id);
    return { profile };
  });

  app.delete('/api/v1/profiles/:id', async (request) => {
    const { id } = request.params as { id: string };
    const query = ForceQuerySchema.parse(request.query ?? {});
    await engine.deleteProfile(id, { force: query.force });
    return { ok: true };
  });

  app.get('/api/v1/profiles/:id/models', async (request) => {
    const { id } = request.params as { id: string };
    const query = (request.query ?? {}) as { refresh?: string | boolean };
    const refresh = query.refresh === 'true' || query.refresh === true;
    return engine.acp.discoverModels(id, refresh);
  });

  app.post('/api/v1/profiles/:id/clone', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = CloneProfileInputSchema.parse(request.body);
    const profile = await engine.cloneProfileSafe(id, body);
    return reply.code(201).send({ profile });
  });

  app.post('/api/v1/profiles/:id/restart', async (request) => {
    const { id } = request.params as { id: string };
    await engine.acp.restartProfile(id);
    const profile = await engine.getProfileWithStatus(id);
    return { profile };
  });

  app.get('/api/v1/profiles/:id/rules', async (request) => {
    const { id } = request.params as { id: string };
    const content = await engine.profiles.getRules(id);
    return { content };
  });

  app.put('/api/v1/profiles/:id/rules', async (request) => {
    const { id } = request.params as { id: string };
    const body = PutRulesInputSchema.parse(request.body);
    await engine.profiles.putRules(id, body.content);
    const profile = await engine.getProfileWithStatus(id);
    return { profile };
  });

  app.get('/api/v1/profiles/:id/mcp', async (request) => {
    const { id } = request.params as { id: string };
    const config = await engine.profiles.getMcpConfig(id);
    return { config };
  });

  app.put('/api/v1/profiles/:id/mcp', async (request) => {
    const { id } = request.params as { id: string };
    const body = PutMcpInputSchema.parse(request.body);
    await engine.profiles.putMcpConfig(id, body);
    const profile = await engine.getProfileWithStatus(id);
    return { profile };
  });

  app.get('/api/v1/profiles/:id/settings', async (request) => {
    const { id } = request.params as { id: string };
    const settings = await engine.profiles.getSettings(id);
    return { settings };
  });

  app.put('/api/v1/profiles/:id/settings', async (request) => {
    const { id } = request.params as { id: string };
    const body = ProfileSettingsPatchSchema.parse(request.body);
    const { settings } = await engine.profiles.putSettings(id, body);
    const profile = await engine.getProfileWithStatus(id);
    return { settings, profile };
  });

  app.put('/api/v1/profiles/:id/secret', async (request) => {
    const { id } = request.params as { id: string };
    const body = SetSecretInputSchema.parse(request.body);
    await engine.profiles.setApiKey(id, body.apiKey);
    const profile = await engine.getProfileWithStatus(id);
    return { profile };
  });

  app.delete('/api/v1/profiles/:id/secret', async (request) => {
    const { id } = request.params as { id: string };
    await engine.profiles.deleteApiKey(id);
    const profile = await engine.getProfileWithStatus(id);
    return { profile };
  });

  app.get('/api/v1/profiles/:id/plugins', async (request) => {
    const { id } = request.params as { id: string };
    const plugins = await engine.plugins.listProfilePlugins(id);
    return { plugins };
  });

  app.post('/api/v1/profiles/:id/plugins/clone-from-host', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = ClonePluginInputSchema.parse(request.body);
    const plugin = await engine.plugins.cloneFromHost(id, body);
    return reply.code(201).send({ plugin });
  });

  app.post('/api/v1/profiles/:id/plugins/install', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = InstallPluginInputSchema.parse(request.body);
    const result = await engine.plugins.installPlugin(id, body);
    return reply.code(201).send(result);
  });

  app.patch('/api/v1/profiles/:id/plugins/:name', async (request) => {
    const { id, name } = request.params as { id: string; name: string };
    const body = TogglePluginInputSchema.parse(request.body);
    const plugin = await engine.plugins.setPluginEnabled(id, name, body.enabled);
    return { plugin };
  });

  app.delete('/api/v1/profiles/:id/plugins/:name', async (request) => {
    const { id, name } = request.params as { id: string; name: string };
    const query = UninstallPluginQuerySchema.parse(request.query ?? {});
    await engine.plugins.uninstallPlugin(id, name, query);
    return { ok: true };
  });
}
