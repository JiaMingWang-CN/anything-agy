import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveStoragePaths, WorkbenchEngine } from '@anything-agy/core';
import { createServerApp } from './app.js';
import { loadDaemonConfig } from './daemon-config.js';
import { diagnoseDirectoryPickerMode } from './directory-picker.js';

function resolveDefaultWebDistDir(): string | undefined {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(currentDir, '../../web/dist'),
    path.resolve(process.cwd(), 'apps/web/dist'),
  ];
  for (const candidate of candidates) {
    try {
      if (
        fs.statSync(candidate).isDirectory() &&
        fs.existsSync(path.join(candidate, 'index.html'))
      ) {
        return candidate;
      }
    } catch {
      // Web build not present at this candidate
    }
  }
  return undefined;
}

export async function startServer(): Promise<{
  close: () => Promise<void>;
  address: string;
  directoryPicker: { mode: 'native' | 'browse'; reason: string };
}> {
  const paths = resolveStoragePaths();
  const loadedConfig = await loadDaemonConfig(paths.daemonConfigPath);
  const defaultWebDistDir = loadedConfig.webDistDir ?? resolveDefaultWebDistDir();
  const config = {
    ...loadedConfig,
    ...(defaultWebDistDir !== undefined ? { webDistDir: defaultWebDistDir } : {}),
  };

  const engine = new WorkbenchEngine({
    homeDir: paths.homeDir,
    idleTimeoutMs: config.idleTimeoutMs,
    ...(config.agyBinPath !== undefined ? { agyBinPath: config.agyBinPath } : {}),
  });

  const picker = await diagnoseDirectoryPickerMode({ bindHost: config.host });
  const app = await createServerApp({
    engine,
    config,
    directoryPickerMode: picker.mode,
  });

  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    await app.close().catch(() => undefined);
    await engine.shutdown().catch(() => undefined);
  };

  const onSigInt = () => {
    void shutdown().finally(() => process.exit(0));
  };
  const onSigTerm = () => {
    void shutdown().finally(() => process.exit(0));
  };

  process.on('SIGINT', onSigInt);
  process.on('SIGTERM', onSigTerm);

  const address = await app.listen({
    host: config.host,
    port: config.port,
  });

  return {
    address,
    directoryPicker: picker,
    close: async () => {
      process.off('SIGINT', onSigInt);
      process.off('SIGTERM', onSigTerm);
      await shutdown();
    },
  };
}

const isMainEntry =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMainEntry) {
  startServer()
    .then(({ address, directoryPicker }) => {
      console.log(`Anything-AGY daemon listening on ${address}`);
      console.log(
        `Directory picker mode: ${directoryPicker.mode} (${directoryPicker.reason})`,
      );
    })
    .catch((err) => {
      console.error('Failed to start Anything-AGY daemon:', err);
      process.exit(1);
    });
}
