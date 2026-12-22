import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isDevAutoUnlockEligible } from './aiAccessPolicy';
import { createInitialAutonomousState, normalizeAutonomousState } from './autonomousEngine';
import type { AutonomousBotState, StorageDriver } from './types';

const GCS_BUCKET_RE = /^[a-z0-9][a-z0-9._-]{1,61}[a-z0-9]$/;
const GCS_OBJECT_RE = /^[A-Za-z0-9._/-]{1,128}$/;

export interface StorageBackendConfig {
  driver: StorageDriver;
  bucketName: string | null;
  objectName: string;
  localFilePath: string;
  upstashUrl?: string | null;
  upstashToken?: string | null;
}

export function safeSecretEqual(expected: string, provided: string): boolean {
  const a = crypto.createHash('sha256').update(expected).digest();
  const b = crypto.createHash('sha256').update(provided).digest();
  return crypto.timingSafeEqual(a, b);
}

export function resolveStorageBackend(env: NodeJS.ProcessEnv = process.env): StorageBackendConfig {
  const rawBucket = (env.GCS_STATE_BUCKET ?? '').trim();
  const rawObject = (env.UPSTASH_STATE_KEY ?? env.GCS_STATE_OBJECT ?? 'quantpulse-state.json').trim();
  const objectName =
    GCS_OBJECT_RE.test(rawObject) && !rawObject.includes('..') && !rawObject.startsWith('/')
      ? rawObject
      : 'quantpulse-state.json';

  const baseDir = path.resolve(process.cwd(), '.data');
  const fileName = path.basename(objectName) || 'quantpulse-state.json';
  const resolvedLocal = path.resolve(baseDir, fileName);
  const safeLocalPath = resolvedLocal.startsWith(baseDir + path.sep)
    ? resolvedLocal
    : path.join(baseDir, 'quantpulse-state.json');

  const rawUpstashUrl = (env.UPSTASH_REDIS_REST_URL ?? '').trim();
  const rawUpstashToken = (env.UPSTASH_REDIS_REST_TOKEN ?? '').trim();
  if (rawUpstashUrl && rawUpstashToken) {
    try {
      const parsed = new URL(rawUpstashUrl);
      if (parsed.protocol === 'https:' || (parsed.protocol === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost'))) {
        return {
          driver: 'upstash_redis',
          bucketName: parsed.hostname,
          objectName,
          localFilePath: safeLocalPath,
          upstashUrl: parsed.origin,
          upstashToken: rawUpstashToken,
        };
      }
    } catch {
      // невалідний UPSTASH_REDIS_REST_URL — переходимо до наступного драйвера
    }
  }

  if (rawBucket && GCS_BUCKET_RE.test(rawBucket)) {
    return {
      driver: 'gcs',
      bucketName: rawBucket,
      objectName,
      localFilePath: safeLocalPath,
    };
  }

  return {
    driver: 'local_file',
    bucketName: null,
    objectName: fileName,
    localFilePath: safeLocalPath,
  };
}

export interface BotControlAccessResult {
  allowed: boolean;
  requiresSecret: boolean;
  mode: 'cron_secret' | 'dev_auto_unlock' | 'blocked_missing_secret' | 'blocked_invalid_secret';
  errorUk?: string;
}

export function resolveBotControlAccess(params: {
  nodeEnv: string | undefined;
  cronSecretEnv: string | undefined;
  providedSecretHeader?: string;
  providedBearerHeader?: string;
  hostHeader?: string;
  xForwardedHostHeader?: string;
  allowDevAutoUnlock?: boolean;
}): BotControlAccessResult {
  const expected = (params.cronSecretEnv ?? '').trim();
  const bearerRaw = (params.providedBearerHeader ?? '').trim();
  const bearerToken = bearerRaw.toLowerCase().startsWith('bearer ')
    ? bearerRaw.slice(7).trim()
    : '';
  const provided = (params.providedSecretHeader ?? '').trim() || bearerToken;

  if (expected.length > 0 && provided.length > 0 && safeSecretEqual(expected, provided)) {
    return { allowed: true, requiresSecret: true, mode: 'cron_secret' };
  }

  const devEligible = isDevAutoUnlockEligible({
    nodeEnv: params.nodeEnv,
    hostHeader: params.hostHeader,
    xForwardedHostHeader: params.xForwardedHostHeader,
  });

  if (devEligible && (params.allowDevAutoUnlock === true || expected.length === 0)) {
    return { allowed: true, requiresSecret: expected.length > 0, mode: 'dev_auto_unlock' };
  }

  if (expected.length > 0) {
    return {
      allowed: false,
      requiresSecret: true,
      mode: 'blocked_invalid_secret',
      errorUk: 'Потрібен чинний секрет планувальника (CRON_SECRET) для керування 24/7 ботом.',
    };
  }

  return {
    allowed: false,
    requiresSecret: true,
    mode: 'blocked_missing_secret',
    errorUk:
      'У продакшні задайте змінну середовища CRON_SECRET на сервері Cloud Run, щоб захистити автономного бота від сторонніх змін.',
  };
}

let cachedGcpToken: { token: string; expiresAt: number } | null = null;

async function getGcpAccessToken(): Promise<string> {
  const envToken = (process.env.GOOGLE_OAUTH_ACCESS_TOKEN ?? '').trim();
  if (envToken) return envToken;

  const now = Date.now();
  if (cachedGcpToken && now < cachedGcpToken.expiresAt) {
    return cachedGcpToken.token;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3500);
  try {
    const resp = await fetch(
      'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token',
      {
        headers: { 'Metadata-Flavor': 'Google' },
        signal: controller.signal,
      },
    );
    if (!resp.ok) {
      throw new Error(`Metadata server HTTP ${resp.status}`);
    }
    const data = (await resp.json()) as { access_token?: string; expires_in?: number };
    if (!data.access_token) {
      throw new Error('Порожній токен сервісного акаунту GCP.');
    }
    const ttlMs = Math.max(60_000, ((data.expires_in ?? 300) - 60) * 1000);
    cachedGcpToken = { token: data.access_token, expiresAt: now + ttlMs };
    return data.access_token;
  } finally {
    clearTimeout(timer);
  }
}

let ioQueue: Promise<unknown> = Promise.resolve();

function serializeIo<T>(fn: () => Promise<T>): Promise<T> {
  const next = ioQueue.then(fn, fn);
  ioQueue = next.catch(() => undefined);
  return next;
}

export async function readAutonomousState(cfg: StorageBackendConfig): Promise<AutonomousBotState> {
  return serializeIo(async () => {
    if (cfg.driver === 'upstash_redis' && cfg.upstashUrl && cfg.upstashToken) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 6000);
      try {
        const resp = await fetch(cfg.upstashUrl, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${cfg.upstashToken}`,
            'Content-Type': 'application/json; charset=utf-8',
          },
          body: JSON.stringify(['GET', cfg.objectName]),
          signal: controller.signal,
        });
        if (!resp.ok) {
          throw new Error(`Upstash GET HTTP ${resp.status}`);
        }
        const data = (await resp.json()) as { result?: string | null; error?: string };
        if (data.error) {
          throw new Error(`Upstash GET error: ${data.error}`);
        }
        if (!data.result || typeof data.result !== 'string') {
          return createInitialAutonomousState();
        }
        return normalizeAutonomousState(JSON.parse(data.result));
      } catch (err) {
        console.error('Помилка читання стану з Upstash Redis:', err);
        throw err;
      } finally {
        clearTimeout(timer);
      }
    }

    if (cfg.driver === 'gcs' && cfg.bucketName) {
      try {
        const token = await getGcpAccessToken();
        const url = `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(
          cfg.bucketName,
        )}/o/${encodeURIComponent(cfg.objectName)}?alt=media`;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 6000);
        try {
          const resp = await fetch(url, {
            headers: { Authorization: `Bearer ${token}` },
            signal: controller.signal,
          });
          if (resp.status === 404) {
            return createInitialAutonomousState();
          }
          if (!resp.ok) {
            throw new Error(`GCS GET HTTP ${resp.status}`);
          }
          const raw = (await resp.json()) as unknown;
          return normalizeAutonomousState(raw);
        } finally {
          clearTimeout(timer);
        }
      } catch (err) {
        console.error('Помилка читання стану з Cloud Storage:', err);
        throw err;
      }
    }

    try {
      const text = await fs.readFile(cfg.localFilePath, 'utf8');
      return normalizeAutonomousState(JSON.parse(text));
    } catch (err: unknown) {
      if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') {
        return createInitialAutonomousState();
      }
      return createInitialAutonomousState();
    }
  });
}

export async function writeAutonomousState(
  cfg: StorageBackendConfig,
  state: AutonomousBotState,
): Promise<void> {
  return serializeIo(async () => {
    const payload = JSON.stringify(state, null, 2);

    if (cfg.driver === 'upstash_redis' && cfg.upstashUrl && cfg.upstashToken) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      try {
        const resp = await fetch(cfg.upstashUrl, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${cfg.upstashToken}`,
            'Content-Type': 'application/json; charset=utf-8',
          },
          body: JSON.stringify(['SET', cfg.objectName, payload]),
          signal: controller.signal,
        });
        if (!resp.ok) {
          throw new Error(`Upstash SET HTTP ${resp.status}`);
        }
        const data = (await resp.json()) as { result?: string; error?: string };
        if (data.error) {
          throw new Error(`Upstash SET error: ${data.error}`);
        }
        return;
      } finally {
        clearTimeout(timer);
      }
    }

    if (cfg.driver === 'gcs' && cfg.bucketName) {
      const token = await getGcpAccessToken();
      const url = `https://storage.googleapis.com/upload/storage/v1/b/${encodeURIComponent(
        cfg.bucketName,
      )}/o?uploadType=media&name=${encodeURIComponent(cfg.objectName)}`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      try {
        const resp = await fetch(url, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json; charset=utf-8',
          },
          body: payload,
          signal: controller.signal,
        });
        if (!resp.ok) {
          throw new Error(`GCS UPLOAD HTTP ${resp.status}`);
        }
        return;
      } finally {
        clearTimeout(timer);
      }
    }

    const dir = path.dirname(cfg.localFilePath);
    await fs.mkdir(dir, { recursive: true });
    const tmpPath = `${cfg.localFilePath}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmpPath, payload, 'utf8');
    await fs.rename(tmpPath, cfg.localFilePath);
  });
}
