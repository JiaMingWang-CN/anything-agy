import os from 'node:os';
import path from 'node:path';
import { AppError, PROFILE_ID_REGEX } from '@anything-agy/protocol';

export interface StoragePaths {
  readonly homeDir: string;
  readonly appRootDir: string;
  readonly profilesDir: string;
  readonly dbPath: string;
  readonly daemonConfigPath: string;
  readonly probeEmptyDir: string;
  readonly hostGeminiDir: string;
  readonly hostPluginsDir: string;
  profileDir(profileId: string): string;
  profileGeminiRelDir(profileId: string): string;
}

export function resolveStoragePaths(
  homeDir: string = os.homedir(),
  rootFolderName: string = '.anything-agy',
): StoragePaths {
  if (
    !rootFolderName ||
    rootFolderName.includes('..') ||
    rootFolderName.includes('/') ||
    rootFolderName.includes('\\')
  ) {
    throw new AppError('VALIDATION_ERROR', `Invalid rootFolderName: ${rootFolderName}`);
  }

  const resolvedHome = path.resolve(homeDir);
  const appRootDir = path.join(resolvedHome, rootFolderName);
  const profilesDir = path.join(appRootDir, 'profiles');
  const dbPath = path.join(appRootDir, 'app.db');
  const daemonConfigPath = path.join(appRootDir, 'daemon.json');
  const probeEmptyDir = path.join(appRootDir, 'probe-empty');
  const hostGeminiDir = path.join(resolvedHome, '.gemini');
  const hostPluginsDir = path.join(hostGeminiDir, 'config', 'plugins');

  const assertProfileId = (profileId: string): void => {
    if (!PROFILE_ID_REGEX.test(profileId)) {
      throw new AppError('VALIDATION_ERROR', `Invalid profileId: "${profileId}"`);
    }
  };

  return {
    homeDir: resolvedHome,
    appRootDir,
    profilesDir,
    dbPath,
    daemonConfigPath,
    probeEmptyDir,
    hostGeminiDir,
    hostPluginsDir,
    profileDir(profileId: string): string {
      assertProfileId(profileId);
      return path.join(profilesDir, profileId);
    },
    profileGeminiRelDir(profileId: string): string {
      assertProfileId(profileId);
      return `${rootFolderName}/profiles/${profileId}`;
    },
  };
}
