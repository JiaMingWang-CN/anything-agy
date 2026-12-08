import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { AppError } from '@anything-agy/protocol';

export interface DaemonConfig {
  host: string;
  port: number;
  authTokenHash?: string;
  envToken?: string;
  devOrigin?: string;
  idleTimeoutMs: number;
  agyBinPath?: string;
  webDistDir?: string;
}

interface DaemonFileConfig {
  port?: unknown;
  authTokenHash?: unknown;
  idleTimeoutMs?: unknown;
  agyBinPath?: unknown;
  webDistDir?: unknown;
}

const DEFAULT_PORT = 4318;
const DEFAULT_IDLE_TIMEOUT_MS = 900_000;

function isErrnoException(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && 'code' in err;
}

function sha256Buffer(value: string): Buffer {
  return crypto.createHash('sha256').update(value, 'utf8').digest();
}

export function hashTokenScrypt(plain: string): string {
  const saltHex = crypto.randomBytes(16).toString('hex');
  const hashHex = crypto.scryptSync(plain, saltHex, 64).toString('hex');
  return `scrypt:${saltHex}:${hashHex}`;
}

export function verifyToken(
  candidate: string,
  cfg: Pick<DaemonConfig, 'envToken' | 'authTokenHash'>,
): boolean {
  if (typeof candidate !== 'string' || candidate.length === 0) {
    return false;
  }

  if (cfg.envToken !== undefined && cfg.envToken.length > 0) {
    return crypto.timingSafeEqual(sha256Buffer(candidate), sha256Buffer(cfg.envToken));
  }

  if (cfg.authTokenHash !== undefined && cfg.authTokenHash.length > 0) {
    const parts = cfg.authTokenHash.split(':');
    if (parts.length !== 3 || parts[0] !== 'scrypt') {
      return false;
    }
    const saltHex = parts[1] ?? '';
    const expectedHex = parts[2] ?? '';
    if (!/^[0-9a-f]+$/i.test(saltHex) || !/^[0-9a-f]{128}$/i.test(expectedHex)) {
      return false;
    }
    const expectedBuf = Buffer.from(expectedHex, 'hex');
    const derived = crypto.scryptSync(candidate, saltHex, expectedBuf.length);
    if (derived.length !== expectedBuf.length) {
      return false;
    }
    return crypto.timingSafeEqual(derived, expectedBuf);
  }

  return false;
}

export async function loadDaemonConfig(
  daemonConfigPath: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<DaemonConfig> {
  let fileCfg: DaemonFileConfig = {};
  try {
    const raw = await fs.readFile(daemonConfigPath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      fileCfg = parsed as DaemonFileConfig;
    } else {
      throw new AppError('INTERNAL_ERROR', `Invalid daemon config JSON in ${daemonConfigPath}`);
    }
  } catch (err) {
    if (err instanceof AppError) {
      throw err;
    }
    if (err instanceof SyntaxError) {
      throw new AppError('INTERNAL_ERROR', `Corrupted daemon config JSON in ${daemonConfigPath}`);
    }
    if (!isErrnoException(err) || err.code !== 'ENOENT') {
      throw err;
    }
  }

  let port = DEFAULT_PORT;
  if (typeof fileCfg.port === 'number' && Number.isInteger(fileCfg.port) && fileCfg.port > 0 && fileCfg.port <= 65535) {
    port = fileCfg.port;
  }
  if (env.AGY_WORKBENCH_PORT !== undefined && env.AGY_WORKBENCH_PORT.trim().length > 0) {
    const parsedPort = Number(env.AGY_WORKBENCH_PORT);
    if (Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535) {
      port = parsedPort;
    }
  }

  const idleTimeoutMs =
    typeof fileCfg.idleTimeoutMs === 'number' &&
    Number.isFinite(fileCfg.idleTimeoutMs) &&
    fileCfg.idleTimeoutMs > 0
      ? fileCfg.idleTimeoutMs
      : DEFAULT_IDLE_TIMEOUT_MS;

  const envToken =
    env.AGY_WORKBENCH_TOKEN && env.AGY_WORKBENCH_TOKEN.length > 0
      ? env.AGY_WORKBENCH_TOKEN
      : undefined;

  const authTokenHash =
    typeof fileCfg.authTokenHash === 'string' && fileCfg.authTokenHash.length > 0
      ? fileCfg.authTokenHash
      : undefined;

  const agyBinPath =
    (env.AGY_BIN && env.AGY_BIN.trim().length > 0 ? env.AGY_BIN.trim() : undefined) ??
    (typeof fileCfg.agyBinPath === 'string' && fileCfg.agyBinPath.trim().length > 0
      ? fileCfg.agyBinPath.trim()
      : undefined);

  const devOrigin =
    env.AGY_WORKBENCH_DEV_ORIGIN && env.AGY_WORKBENCH_DEV_ORIGIN.trim().length > 0
      ? env.AGY_WORKBENCH_DEV_ORIGIN.trim()
      : env.NODE_ENV === 'development'
        ? 'http://localhost:5173'
        : undefined;

  const webDistDir =
    (env.AGY_WORKBENCH_WEB_DIST && env.AGY_WORKBENCH_WEB_DIST.trim().length > 0
      ? env.AGY_WORKBENCH_WEB_DIST.trim()
      : undefined) ??
    (typeof fileCfg.webDistDir === 'string' && fileCfg.webDistDir.trim().length > 0
      ? fileCfg.webDistDir.trim()
      : undefined);

  return {
    host: '127.0.0.1',
    port,
    idleTimeoutMs,
    ...(authTokenHash !== undefined ? { authTokenHash } : {}),
    ...(envToken !== undefined ? { envToken } : {}),
    ...(devOrigin !== undefined ? { devOrigin } : {}),
    ...(agyBinPath !== undefined ? { agyBinPath } : {}),
    ...(webDistDir !== undefined ? { webDistDir } : {}),
  };
}

/**
 * In-memory single-use ticket store for EventSource SSE authentication.
 */
export class SseTicketStore {
  private readonly tickets = new Map<string, number>();

  private prune(now: number): void {
    for (const [token, expiresAt] of this.tickets.entries()) {
      if (expiresAt <= now) {
        this.tickets.delete(token);
      }
    }
  }

  issue(ttlMs = 30_000): string {
    const now = Date.now();
    this.prune(now);
    const token = crypto.randomBytes(24).toString('base64url');
    this.tickets.set(token, now + ttlMs);
    return token;
  }

  consume(ticket: string): boolean {
    if (!ticket) {
      return false;
    }
    const now = Date.now();
    this.prune(now);
    const expiresAt = this.tickets.get(ticket);
    if (expiresAt === undefined) {
      return false;
    }
    this.tickets.delete(ticket);
    return expiresAt > now;
  }
}
