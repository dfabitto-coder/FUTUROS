import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import {
  AccountBalance,
  AdaptiveBlockEntry,
  AuditEntry,
  BotState,
  CalibrationRollbackCheckpoint,
  Candle,
  CumulativeStats,
  LogEntry,
  MarketRegime,
  OrderRecord,
  Position,
  SelfAdaptationEvent,
  StrategyConfig,
  StrategyProposal,
  TelegramEventPreferences,
  TradingMode,
  WeeklyHealthCheckResult,
  WatchlistReviewReport,
  WeeklyWalkForwardResult,
} from '../types/index.js';
import { DEFAULT_STRATEGY_CONFIG, DEFAULT_WATCHLIST, SECTOR_MAP } from '../config/strategy.config.js';
import {
  decryptSecret,
  encryptSecret,
  isValidTelegramTokenFormat,
  maskCredential,
  sanitizeTelegramChatId,
  sanitizeTelegramToken,
} from '../utils/encryption.js';

interface StoredValue {
  type: 'string' | 'hash' | 'list';
  value: unknown;
  expiresAt?: number;
  fetchedAt?: number;
  updatedAt?: number;
}

export const VAULT_COOKIE_NAME = 'bot_okx_vault';

const CANDIDATE_SNAPSHOT_FILES = [
  path.join(os.tmpdir(), '.upstash-redis-store.json'),
];

function isLocalOnlyKey(key: string): boolean {
  return (
    key === 'logs_recientes' ||
    key.startsWith('velas_cache:') ||
    key.startsWith('audit_log:')
  );
}

function getReadCacheTtlMs(key: string): number {
  if (key.startsWith('grid_job:') || key.startsWith('lab_jobs:')) {
    return 5_000;
  }
  if (
    key.startsWith('credenciales:') ||
    key.startsWith('telegram:') ||
    key.startsWith('usuarios:') ||
    key.startsWith('usuario_email:') ||
    key.startsWith('sesiones:') ||
    key.startsWith('watchlist:') ||
    key.startsWith('health_check:') ||
    key.startsWith('watchlist_review:') ||
    key === 'config:cron_secret' ||
    key === 'ultimo_usuario_activo'
  ) {
    return 15_000;
  }
  if (
    key === 'estado_bot' ||
    key === 'ordenes_recientes' ||
    key === 'logs_recientes' ||
    key.startsWith('estadisticas_diarias:') ||
    key.startsWith('estadisticas_acumuladas:') ||
    key.startsWith('ultimo_balance:')
  ) {
    return 15_000;
  }
  return 15_000;
}

export class UpstashRedisService {
  private restUrl = '';
  private restToken = '';
  private memoryStore: Map<string, StoredValue> = new Map();
  private negativeCache: Map<string, number> = new Map();
  private connected = true;
  private lastPingTs = Date.now();
  private saveTimer: NodeJS.Timeout | null = null;
  private quotaExceededUntil = 0;
  private lastQuotaError: string | null = null;
  private lastRemoteError: string | null = null;
  private pendingRemoteSyncKeys: Set<string> = new Set();
  private lastRemoteWarnTs: Map<string, number> = new Map();
  private lastBalancePersistMeta: Map<string, { ts: number; totalEqUsdt: number }> = new Map();

  constructor() {
    this.refreshEnvConfig();
    this.loadLocalSnapshot();
  }

  private refreshEnvConfig(): void {
    const rawUrl = (process.env.UPSTASH_REDIS_REST_URL || '')
      .trim()
      .replace(/^["']|["']$/g, '')
      .replace(/\/$/, '');
    const rawToken = (process.env.UPSTASH_REDIS_REST_TOKEN || '')
      .trim()
      .replace(/^["']|["']$/g, '');
    this.restUrl = rawUrl.startsWith('https://') ? rawUrl : '';
    this.restToken = rawToken;
  }

  public isRemoteConfigured(): boolean {
    this.refreshEnvConfig();
    return Boolean(this.restUrl && this.restToken);
  }

  public isQuotaExceeded(): boolean {
    return Date.now() < this.quotaExceededUntil;
  }

  public getQuotaStatus(): {
    quotaExceeded: boolean;
    lastQuotaError: string | null;
    cooldownRemainingSeconds: number;
  } {
    const remaining = Math.max(0, Math.ceil((this.quotaExceededUntil - Date.now()) / 1000));
    return {
      quotaExceeded: remaining > 0,
      lastQuotaError: this.lastQuotaError,
      cooldownRemainingSeconds: remaining,
    };
  }

  public isHealthy(): boolean {
    return this.connected;
  }

  private loadLocalSnapshot(): void {
    const remoteEnabled = this.isRemoteConfigured();
    const filesToLoad =
      remoteEnabled && process.env.VERCEL
        ? CANDIDATE_SNAPSHOT_FILES.filter((p) => p.startsWith('/tmp/'))
        : CANDIDATE_SNAPSHOT_FILES;
    for (const filePath of filesToLoad) {
      try {
        if (fs.existsSync(filePath)) {
          const raw = fs.readFileSync(filePath, 'utf8');
          const parsed = JSON.parse(raw) as Record<string, StoredValue>;
          const now = Date.now();
          for (const [k, v] of Object.entries(parsed)) {
            if (!v.expiresAt || v.expiresAt > now) {
              // When remote Upstash is configured, treat disk-loaded remote keys as stale (fetchedAt: 0)
              // so the first read always verifies the latest truth from Upstash Redis.
              const fetchedAt =
                remoteEnabled && !isLocalOnlyKey(k) ? 0 : v.fetchedAt || now;
              this.memoryStore.set(k, { ...v, fetchedAt });
            }
          }
        }
      } catch {
        // Ignore corrupt or inaccessible snapshot file
      }
    }
  }

  private scheduleSnapshotSave(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.flushSnapshotSync();
    }, 150);
  }

  public flushSnapshotSync(): void {
    const obj: Record<string, StoredValue> = {};
    const now = Date.now();
    for (const [k, v] of this.memoryStore.entries()) {
      if (!v.expiresAt || v.expiresAt > now) {
        obj[k] = v;
      }
    }
    const serialized = JSON.stringify(obj);
    for (const filePath of CANDIDATE_SNAPSHOT_FILES) {
      try {
        fs.writeFileSync(filePath, serialized, 'utf8');
        break;
      } catch {
        // Try next path (e.g. /tmp on Vercel Serverless)
      }
    }
  }

  public exportEncryptedServerVault(userId = 'usr_admin_default'): string {
    const MAX_VAULT_JSON_CHARS = 3000;
    const MAX_VAULT_TOKEN_BYTES = 3850;
    const VAULT_MAGIC_V2 = Buffer.from('V2', 'ascii');

    const getHashMemory = (k: string): Record<string, string> | null => {
      const entry = this.checkExpiry(k);
      if (entry && entry.type === 'hash' && entry.value) {
        return entry.value as Record<string, string>;
      }
      return null;
    };

    const pickNewestHash = (keys: string[]): Record<string, string> | null => {
      let best: Record<string, string> | null = null;
      let bestTs = -1;
      for (const k of keys) {
        const h = getHashMemory(k);
        if (!h) continue;
        const ts = Number(h.updatedAt || 0);
        if (!best || ts > bestTs) {
          best = h;
          bestTs = ts;
        }
      }
      return best;
    };

    const demo = pickNewestHash([
      `credenciales:${userId}:demo`,
      'credenciales:global:demo',
      'credenciales:usr_admin_default:demo',
    ]);
    const live = pickNewestHash([
      `credenciales:${userId}:live`,
      'credenciales:global:live',
      'credenciales:usr_admin_default:live',
    ]);
    const telegram = pickNewestHash([
      `telegram:${userId}`,
      'telegram:global',
      'telegram:usr_admin_default',
    ]);
    const cronSecret = getHashMemory('config:cron_secret');
    const userPrefs = pickNewestHash([
      `usuarios:${userId}`,
      'usuarios:global',
      'usuarios:usr_admin_default',
    ]);

    // Only keep minimal current botState (no openPositions, orderTimestamps, logs, or history)
    const rawBotState = getHashMemory('estado_bot');
    const minimalBotState: Record<string, string> | null = rawBotState?.state
      ? {
          state: rawBotState.state,
          mode: rawBotState.mode || 'demo',
          activeInstId: rawBotState.activeInstId || 'BTC-USDT-SWAP',
          updatedAt: rawBotState.updatedAt || String(Date.now()),
        }
      : null;

    // Skip watchlist when remote Upstash Redis is configured (already persisted in Redis)
    let watchlistEntry: { items: string[]; updatedAt: number } | null = null;
    if (!this.isRemoteConfigured()) {
      const getListMemory = (k: string): { items: string[]; updatedAt: number } | null => {
        const entry = this.checkExpiry(k);
        if (entry && entry.type === 'list' && Array.isArray(entry.value) && entry.value.length > 0) {
          return {
            items: entry.value as string[],
            updatedAt: entry.updatedAt || entry.fetchedAt || 0,
          };
        }
        return null;
      };

      const watchlistCandidates = [
        getListMemory(`watchlist:${userId}`),
        getListMemory('watchlist:global'),
        getListMemory('watchlist:usr_admin_default'),
      ].filter((x): x is { items: string[]; updatedAt: number } => Boolean(x));
      watchlistCandidates.sort((a, b) => b.updatedAt - a.updatedAt);
      watchlistEntry = watchlistCandidates[0] || null;
    }

    const vaultObj: Record<string, unknown> = {
      v: 1,
      ts: Date.now(),
      userId,
      ...(demo ? { demo } : {}),
      ...(live ? { live } : {}),
      ...(telegram ? { telegram } : {}),
      ...(cronSecret ? { cronSecret } : {}),
      ...(userPrefs ? { userPrefs: { ...userPrefs } } : {}),
      ...(minimalBotState ? { botState: minimalBotState } : {}),
      ...(watchlistEntry?.items?.length
        ? { watchlist: watchlistEntry.items, watchlistUpdatedAt: watchlistEntry.updatedAt }
        : {}),
    };

    const encodeCompactToken = (obj: Record<string, unknown>): { jsonLen: number; token: string } => {
      const jsonStr = JSON.stringify(obj);
      let payloadStr = jsonStr;
      try {
        const compressed = zlib.deflateRawSync(Buffer.from(jsonStr, 'utf8'));
        const candidate = `z:${compressed.toString('base64')}`;
        if (candidate.length < jsonStr.length) {
          payloadStr = candidate;
        }
      } catch {
        // Fallback to uncompressed JSON
      }

      const encryptedJson = encryptSecret(payloadStr);
      const parsedEnc = JSON.parse(encryptedJson) as { iv: string; tag: string; ciphertext: string };
      const binaryEnvelope = Buffer.concat([
        VAULT_MAGIC_V2,
        Buffer.from(parsedEnc.iv, 'base64'),
        Buffer.from(parsedEnc.tag, 'base64'),
        Buffer.from(parsedEnc.ciphertext, 'base64'),
      ]);
      return {
        jsonLen: jsonStr.length,
        token: `v1.${binaryEnvelope.toString('base64url')}`,
      };
    };

    const trimSteps: Array<() => boolean> = [
      () => {
        if ('watchlist' in vaultObj || 'watchlistUpdatedAt' in vaultObj) {
          delete vaultObj.watchlist;
          delete vaultObj.watchlistUpdatedAt;
          return true;
        }
        return false;
      },
      () => {
        if ('botState' in vaultObj) {
          delete vaultObj.botState;
          return true;
        }
        return false;
      },
      () => {
        const prefs = vaultObj.userPrefs as Record<string, string> | undefined;
        if (prefs && 'preferences' in prefs) {
          const next = { ...prefs };
          delete next.preferences;
          vaultObj.userPrefs = next;
          return true;
        }
        return false;
      },
      () => {
        if ('userPrefs' in vaultObj) {
          delete vaultObj.userPrefs;
          return true;
        }
        return false;
      },
      () => {
        if ('cronSecret' in vaultObj) {
          delete vaultObj.cronSecret;
          return true;
        }
        return false;
      },
    ];

    let encoded = encodeCompactToken(vaultObj);
    for (const dropNonCritical of trimSteps) {
      if (encoded.jsonLen <= MAX_VAULT_JSON_CHARS && encoded.token.length <= MAX_VAULT_TOKEN_BYTES) {
        break;
      }
      if (dropNonCritical()) {
        encoded = encodeCompactToken(vaultObj);
      }
    }

    return encoded.token;
  }

  public hydrateFromEncryptedServerVault(vaultToken?: string | null): void {
    if (!vaultToken || !vaultToken.startsWith('v1.')) return;
    try {
      const rawBuf = Buffer.from(vaultToken.slice(3), 'base64url');
      let encryptedJson = '';

      if (rawBuf.length >= 30 && rawBuf[0] === 0x56 && rawBuf[1] === 0x32) {
        // Compact V2 envelope: 'V2' + iv(12) + tag(16) + ciphertext
        const iv = rawBuf.subarray(2, 14).toString('base64');
        const tag = rawBuf.subarray(14, 30).toString('base64');
        const ciphertext = rawBuf.subarray(30).toString('base64');
        encryptedJson = JSON.stringify({ iv, tag, ciphertext });
      } else {
        // Legacy V1 envelope: base64url of JSON { iv, tag, ciphertext }
        encryptedJson = rawBuf.toString('utf8');
      }

      let plaintext = decryptSecret(encryptedJson);
      if (!plaintext) return;

      if (plaintext.startsWith('z:')) {
        const compressedBuf = Buffer.from(plaintext.slice(2), 'base64');
        plaintext = zlib.inflateRawSync(compressedBuf, { maxOutputLength: 64 * 1024 }).toString('utf8');
      }

      const parsed = JSON.parse(plaintext) as {
        v?: number;
        ts?: number;
        userId?: string;
        demo?: Record<string, string> | null;
        live?: Record<string, string> | null;
        telegram?: Record<string, string> | null;
        cronSecret?: Record<string, string> | null;
        userPrefs?: Record<string, string> | null;
        botState?: Record<string, string> | null;
        watchlist?: string[] | null;
        watchlistUpdatedAt?: number;
      };
      if (!parsed || typeof parsed !== 'object') return;

      const now = Date.now();
      // Never mark vault-hydrated data as remotely "fresh" when remote Upstash is configured,
      // otherwise stale vault tokens from client requests poison the read cache and hide newer Upstash data.
      const vaultFetchedAt = this.isRemoteConfigured() ? 0 : now;

      const setHashIfNewer = (key: string, incoming?: Record<string, string> | null) => {
        if (!incoming || Object.keys(incoming).length === 0) return;
        const existing = this.checkExpiry(key);
        if (existing && existing.type === 'hash' && existing.value) {
          const cur = existing.value as Record<string, string>;
          const curTs = Number(cur.updatedAt || 0);
          const incTs = Number(incoming.updatedAt || 0);
          const hasData = Boolean(
            cur.apiKeyEnc || cur.botTokenEnc || cur.events || cur.preferences || cur.state
          );
          if (hasData && (curTs > incTs || (curTs === incTs && curTs > 0) || incTs === 0)) {
            return;
          }
        }
        this.memoryStore.set(key, {
          type: 'hash',
          value: { ...incoming },
          fetchedAt: vaultFetchedAt,
        });
        this.negativeCache.delete(key);
      };

      const setListIfNewer = (key: string, incoming?: string[] | null, incomingTs = 0) => {
        if (!Array.isArray(incoming) || incoming.length === 0) return;
        const existing = this.checkExpiry(key);
        if (existing && existing.type === 'list' && Array.isArray(existing.value) && existing.value.length > 0) {
          const curTs = Number(existing.updatedAt || 0);
          if (curTs > incomingTs || (curTs === incomingTs && curTs > 0) || incomingTs === 0) {
            return;
          }
        }
        this.memoryStore.set(key, {
          type: 'list',
          value: [...incoming],
          fetchedAt: vaultFetchedAt,
          updatedAt: incomingTs || now,
        });
        this.negativeCache.delete(key);
      };

      const uid = parsed.userId || 'usr_admin_default';
      if (parsed.demo?.apiKeyEnc) {
        setHashIfNewer(`credenciales:${uid}:demo`, parsed.demo);
        setHashIfNewer('credenciales:global:demo', parsed.demo);
        setHashIfNewer('credenciales:usr_admin_default:demo', parsed.demo);
      }
      if (parsed.live?.apiKeyEnc) {
        setHashIfNewer(`credenciales:${uid}:live`, parsed.live);
        setHashIfNewer('credenciales:global:live', parsed.live);
        setHashIfNewer('credenciales:usr_admin_default:live', parsed.live);
      }
      if (parsed.telegram) {
        setHashIfNewer(`telegram:${uid}`, parsed.telegram);
        setHashIfNewer('telegram:global', parsed.telegram);
        setHashIfNewer('telegram:usr_admin_default', parsed.telegram);
      }
      if (parsed.cronSecret?.secretEnc) {
        setHashIfNewer('config:cron_secret', parsed.cronSecret);
      }
      if (parsed.userPrefs) {
        setHashIfNewer(`usuarios:${uid}`, parsed.userPrefs);
        setHashIfNewer('usuarios:global', parsed.userPrefs);
      }
      if (parsed.botState?.state) {
        setHashIfNewer('estado_bot', parsed.botState);
      }
      if (Array.isArray(parsed.watchlist) && parsed.watchlist.length > 0) {
        const wlTs = parsed.watchlistUpdatedAt || parsed.ts || now;
        setListIfNewer(`watchlist:${uid}`, parsed.watchlist, wlTs);
        setListIfNewer('watchlist:global', parsed.watchlist, wlTs);
        setListIfNewer('watchlist:usr_admin_default', parsed.watchlist, wlTs);
      }
      this.scheduleSnapshotSave();
    } catch {
      // Ignore malformed vault token
    }
  }

  private async execRemote(command: unknown[], bypassCooldown = false): Promise<unknown> {
    if (!this.isRemoteConfigured()) return null;
    if (!bypassCooldown && this.isQuotaExceeded()) {
      return null;
    }

    for (let attempt = 0; attempt < 2; attempt++) {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 5000);
      try {
        const res = await fetch(this.restUrl, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${this.restToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(command),
          signal: controller.signal,
        });

        const data = (await res.json().catch(() => ({}))) as {
          result?: unknown;
          error?: string;
        };

        if (!res.ok || data.error) {
          const errMsg = String(data.error || `HTTP ${res.status}`);
          this.lastRemoteError = errMsg;
          if (
            res.status === 429 ||
            /max.*request.*limit|maxmemory|OOM|quota|exceeded/i.test(errMsg)
          ) {
            this.quotaExceededUntil = Date.now() + 5 * 60_000;
            this.lastQuotaError = errMsg;
            return null;
          }
          if (attempt === 0) continue;
          this.connected = true;
          return null;
        }

        this.connected = true;
        this.lastPingTs = Date.now();
        this.lastQuotaError = null;
        this.lastRemoteError = null;
        return data.result;
      } catch (err) {
        this.lastRemoteError = (err as Error)?.message || 'Network error';
        if (attempt === 0) continue;
        this.connected = true;
        return null;
      } finally {
        clearTimeout(timeoutId);
      }
    }
    return null;
  }

  public async purgeVolatileKeysFromRemote(): Promise<{
    ok: boolean;
    deletedCount: number;
    message: string;
  }> {
    const keysToDelete: string[] = ['logs_recientes', 'logs_criticos', 'ordenes_recientes'];
    const pairs = [
      'BTC-USDT-SWAP',
      'ETH-USDT-SWAP',
      'SOL-USDT-SWAP',
      'AVAX-USDT-SWAP',
      'SUI-USDT-SWAP',
      'ARB-USDT-SWAP',
      'OP-USDT-SWAP',
      'UNI-USDT-SWAP',
      'AAVE-USDT-SWAP',
      'LINK-USDT-SWAP',
      'DOGE-USDT-SWAP',
      'PEPE-USDT-SWAP',
    ];
    for (const pair of pairs) {
      for (const tf of ['1m', '5m', '15m', '1H', '4H']) {
        keysToDelete.push(`velas_cache:${pair}:${tf}`);
      }
    }

    let deletedCount = 0;
    if (this.isRemoteConfigured()) {
      const res = await this.execRemote(['DEL', ...keysToDelete], true);
      if (typeof res === 'number') {
        deletedCount = res;
      }
    }
    return {
      ok: true,
      deletedCount,
      message: `Se liberó espacio en Upstash eliminando ${keysToDelete.length} claves temporales de logs y caché de velas (${deletedCount} claves borradas en remoto). Tus credenciales OKX y Telegram se mantienen intactas.`,
    };
  }

  // ✅ FIX: ping() corregido - eliminado el bloque duplicado
  public async ping(): Promise<{ ok: boolean; mode: 'upstash_remote' | 'upstash_embedded'; latencyMs: number }> {
    const start = Date.now();
    if (this.isRemoteConfigured() && !this.isQuotaExceeded()) {
      const res = await this.execRemote(['PING']);
      if (res === 'PONG') {
        if (this.lastQuotaError !== null || this.pendingRemoteSyncKeys.size > 0) {
          console.log('[Upstash] Connection/quota recovered, syncing pending critical keys...');
          await this.syncCriticalKeysToRemote();
          this.lastQuotaError = null;
        }
        return {
          ok: true,
          mode: 'upstash_remote',
          latencyMs: Date.now() - start,
        };
      }
    }
    this.lastPingTs = Date.now();
    return {
      ok: true,
      mode: 'upstash_embedded',
      latencyMs: Date.now() - start,
    };
  }

  private checkExpiry(key: string): StoredValue | undefined {
    const entry = this.memoryStore.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt && Date.now() > entry.expiresAt) {
      this.memoryStore.delete(key);
      return undefined;
    }
    return entry;
  }

  private isReadCacheFresh(key: string, entry?: StoredValue): boolean {
    if (!entry) return false;
    if (this.isQuotaExceeded()) return true;
    const ttl = getReadCacheTtlMs(key);
    return Boolean(entry.fetchedAt && Date.now() - entry.fetchedAt < ttl);
  }

  public async set(key: string, value: string, ttlSeconds?: number): Promise<void> {
    const now = Date.now();
    const expiresAt = ttlSeconds ? now + ttlSeconds * 1000 : undefined;
    this.memoryStore.set(key, { type: 'string', value, expiresAt, fetchedAt: now });
    this.negativeCache.delete(key);
    this.scheduleSnapshotSave();
    if (this.isRemoteConfigured() && !isLocalOnlyKey(key)) {
      const cmd = ttlSeconds ? ['SET', key, value, 'EX', ttlSeconds] : ['SET', key, value];
      for (let attempt = 0; attempt < 3; attempt++) {
        const res = await this.execRemote(cmd, attempt > 0);
        if (res !== null && res !== undefined) break;
        if (attempt < 2) {
          await new Promise((resolve) => setTimeout(resolve, Math.pow(2, attempt) * 100));
        }
      }
    }
  }

  public async get(key: string, bypassCache = false): Promise<string | null> {
    const entry = this.checkExpiry(key);
    if (!bypassCache && entry && entry.type === 'string' && this.isReadCacheFresh(key, entry)) {
      return entry.value as string;
    }
    if (!bypassCache) {
      const negTs = this.negativeCache.get(key);
      if (negTs && Date.now() - negTs < getReadCacheTtlMs(key)) {
        return entry && entry.type === 'string' ? (entry.value as string) : null;
      }
    }

    if (this.isRemoteConfigured() && !isLocalOnlyKey(key) && !this.isQuotaExceeded()) {
      const remote = await this.execRemote(['GET', key]);
      if (typeof remote === 'string') {
        this.memoryStore.set(key, { type: 'string', value: remote, fetchedAt: Date.now() });
        this.negativeCache.delete(key);
        this.scheduleSnapshotSave();
        return remote;
      }
      if (remote === null) {
        this.negativeCache.set(key, Date.now());
      }
    }
    return entry && entry.type === 'string' ? (entry.value as string) : null;
  }

  public async del(key: string): Promise<void> {
    this.memoryStore.delete(key);
    this.negativeCache.delete(key);
    this.scheduleSnapshotSave();
    if (this.isRemoteConfigured() && !isLocalOnlyKey(key)) {
      await this.execRemote(['DEL', key]);
    }
  }

  // ✅ FIX: hset con reintentos y validación
  public async hset(
    key: string,
    fields: Record<string, string>,
    ttlSeconds?: number,
    skipRemote = false
  ): Promise<void> {
    const now = Date.now();
    const existing = this.checkExpiry(key);
    const currentHash =
      existing && existing.type === 'hash'
        ? { ...(existing.value as Record<string, string>) }
        : {};
    for (const [k, v] of Object.entries(fields)) {
      currentHash[k] = String(v);
    }
    const expiresAt = ttlSeconds ? now + ttlSeconds * 1000 : existing?.expiresAt;
    this.memoryStore.set(key, { type: 'hash', value: currentHash, expiresAt, fetchedAt: now });
    this.negativeCache.delete(key);
    this.scheduleSnapshotSave();

    if (!skipRemote && this.isRemoteConfigured() && !isLocalOnlyKey(key)) {
      const flat: string[] = [];
      for (const [k, v] of Object.entries(fields)) {
        flat.push(k, String(v));
      }
      if (flat.length === 0) return;

      const isHighPriorityKey =
        key.startsWith('credenciales:') ||
        key.startsWith('telegram:') ||
        key.startsWith('usuarios:') ||
        key === 'config:cron_secret';

      if (this.isQuotaExceeded() && !isHighPriorityKey) {
        this.pendingRemoteSyncKeys.add(key);
        this.flushSnapshotSync();
        return;
      }

      let saved = false;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const result = await this.execRemote(['HSET', key, ...flat], attempt > 0 && isHighPriorityKey);
          if (result !== null && result !== undefined) {
            saved = true;
            break;
          }
          if (this.isQuotaExceeded() && !isHighPriorityKey) {
            break;
          }
        } catch (err) {
          this.lastRemoteError = (err as Error)?.message || 'Unknown HSET error';
        }

        if (attempt < 2) {
          await new Promise(resolve => setTimeout(resolve, Math.pow(2, attempt) * 150));
        }
      }

      if (saved) {
        this.pendingRemoteSyncKeys.delete(key);
        if (ttlSeconds) {
          await this.execRemote(['EXPIRE', key, ttlSeconds]);
        }
      } else {
        this.pendingRemoteSyncKeys.add(key);
        this.flushSnapshotSync();
        const warnNow = Date.now();
        const prevWarn = this.lastRemoteWarnTs.get(key) || 0;
        if (warnNow - prevWarn >= 60_000) {
          this.lastRemoteWarnTs.set(key, warnNow);
          const reason = this.lastQuotaError || this.lastRemoteError || 'sin respuesta de Upstash';
          console.warn(
            `[Upstash] Remote HSET deferred for ${key} (${reason}). Persisted locally and queued for re-sync.`
          );
        }
      }
    }
  }

  public async hgetall(key: string, bypassCache = false): Promise<Record<string, string> | null> {
    const entry = this.checkExpiry(key);
    if (!bypassCache && entry && entry.type === 'hash' && this.isReadCacheFresh(key, entry)) {
      return { ...(entry.value as Record<string, string>) };
    }
    if (!bypassCache) {
      const negTs = this.negativeCache.get(key);
      if (negTs && Date.now() - negTs < getReadCacheTtlMs(key)) {
        return entry && entry.type === 'hash' ? { ...(entry.value as Record<string, string>) } : null;
      }
    }

    if (this.isRemoteConfigured() && !isLocalOnlyKey(key) && !this.isQuotaExceeded()) {
      const remote = await this.execRemote(['HGETALL', key]);
      let remoteResult: Record<string, string> | null = null;
      if (Array.isArray(remote) && remote.length > 0) {
        remoteResult = {};
        for (let i = 0; i < remote.length; i += 2) {
          remoteResult[String(remote[i])] = String(remote[i + 1]);
        }
      } else if (remote && typeof remote === 'object' && !Array.isArray(remote)) {
        const entries = Object.entries(remote as Record<string, unknown>);
        if (entries.length > 0) {
          remoteResult = {};
          for (const [k, v] of entries) {
            remoteResult[k] = String(v);
          }
        }
      }

      if (remoteResult) {
        if (entry && entry.type === 'hash' && entry.value) {
          const localHash = entry.value as Record<string, string>;
          const localTs = Number(localHash.updatedAt || 0);
          const remoteTs = Number(remoteResult.updatedAt || 0);
          if (localTs > remoteTs) {
            this.memoryStore.set(key, { ...entry, fetchedAt: Date.now() });
            return { ...localHash };
          }
        }
        this.memoryStore.set(key, { type: 'hash', value: remoteResult, fetchedAt: Date.now() });
        this.negativeCache.delete(key);
        this.scheduleSnapshotSave();
        return remoteResult;
      }
      this.negativeCache.set(key, Date.now());
    }
    if (!entry || entry.type !== 'hash') return null;
    return { ...(entry.value as Record<string, string>) };
  }

  public async lpush(key: string, item: string, maxLen: number, ttlSeconds?: number): Promise<void> {
    const now = Date.now();
    const existing = this.checkExpiry(key);
    const list = existing && existing.type === 'list' ? [...(existing.value as string[])] : [];
    list.unshift(item);
    const trimmed = list.slice(0, maxLen);
    const expiresAt = ttlSeconds ? now + ttlSeconds * 1000 : existing?.expiresAt;
    this.memoryStore.set(key, { type: 'list', value: trimmed, expiresAt, fetchedAt: now });
    this.negativeCache.delete(key);
    this.scheduleSnapshotSave();

    if (this.isRemoteConfigured() && !isLocalOnlyKey(key)) {
      await this.execRemote(['LPUSH', key, item]);
      await this.execRemote(['LTRIM', key, 0, maxLen - 1]);
    }
  }

  public async lrange(key: string, start = 0, stop = -1, bypassCache = false): Promise<string[]> {
    const entry = this.checkExpiry(key);
    if (
      entry &&
      entry.type === 'list' &&
      (isLocalOnlyKey(key) || (!bypassCache && this.isReadCacheFresh(key, entry)))
    ) {
      const list = entry.value as string[];
      return stop === -1 ? list.slice(start) : list.slice(start, stop + 1);
    }

    if (this.isRemoteConfigured() && !isLocalOnlyKey(key) && !this.isQuotaExceeded()) {
      const remote = await this.execRemote(['LRANGE', key, start, stop]);
      if (Array.isArray(remote) && remote.length > 0) {
        const mapped = remote.map(String);
        this.memoryStore.set(key, {
          type: 'list',
          value: mapped,
          fetchedAt: Date.now(),
          updatedAt: entry?.updatedAt || Date.now(),
        });
        this.negativeCache.delete(key);
        this.scheduleSnapshotSave();
        return mapped;
      }
    }
    if (!entry || entry.type !== 'list') return [];
    const list = entry.value as string[];
    if (stop === -1) return list.slice(start);
    return list.slice(start, stop + 1);
  }

  public async replaceList(
    key: string,
    items: string[],
    ttlSeconds?: number,
    skipRemote = false
  ): Promise<void> {
    const now = Date.now();
    const expiresAt = ttlSeconds ? now + ttlSeconds * 1000 : undefined;
    this.memoryStore.set(key, {
      type: 'list',
      value: [...items],
      expiresAt,
      fetchedAt: now,
      updatedAt: now,
    });
    this.negativeCache.delete(key);
    this.scheduleSnapshotSave();
    if (!skipRemote && this.isRemoteConfigured() && !isLocalOnlyKey(key)) {
      for (let attempt = 0; attempt < 3; attempt++) {
        const bypass = attempt > 0;
        const delRes = await this.execRemote(['DEL', key], bypass);
        if (items.length === 0) {
          if (delRes !== null && delRes !== undefined) break;
        } else {
          const pushRes = await this.execRemote(['RPUSH', key, ...items], bypass);
          if (pushRes !== null && pushRes !== undefined) {
            if (ttlSeconds) {
              await this.execRemote(['EXPIRE', key, ttlSeconds], bypass);
            }
            break;
          }
        }
        if (attempt < 2) {
          await new Promise((resolve) => setTimeout(resolve, Math.pow(2, attempt) * 100));
        }
      }
    }
  }

  // ============================================================================
  // DOMAIN KEYS
  // ============================================================================

  public async saveSession(sessionId: string, data: { userId: string; email: string; createdAt: number }, ttlSeconds = 86400 * 30): Promise<void> {
    await this.set(`sesiones:${sessionId}`, JSON.stringify(data), ttlSeconds);
    this.flushSnapshotSync();
  }

  public async getSession(sessionId: string): Promise<{ userId: string; email: string; createdAt: number } | null> {
    const raw = await this.get(`sesiones:${sessionId}`);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as { userId: string; email: string; createdAt: number };
    } catch {
      return null;
    }
  }

  public async deleteSession(sessionId: string): Promise<void> {
    await this.del(`sesiones:${sessionId}`);
    this.flushSnapshotSync();
  }

  public async saveUser(userId: string, email: string, passwordHash: string, preferences: StrategyConfig = DEFAULT_STRATEGY_CONFIG): Promise<void> {
    const [existingGlobal, existingUser] = await Promise.all([
      this.hgetall('usuarios:global', true),
      this.hgetall(`usuarios:${userId}`, true),
    ]);
    let preservedPrefs = preferences;
    const globalTs = Number(existingGlobal?.updatedAt || 0);
    const userTs = Number(existingUser?.updatedAt || 0);
    const rawExistingPrefs =
      userTs >= globalTs
        ? existingUser?.preferences || existingGlobal?.preferences
        : existingGlobal?.preferences || existingUser?.preferences;
    if (rawExistingPrefs) {
      try {
        preservedPrefs = { ...DEFAULT_STRATEGY_CONFIG, ...preferences, ...JSON.parse(rawExistingPrefs) };
      } catch {
        preservedPrefs = preferences;
      }
    }

    const payload = {
      userId,
      email: email.toLowerCase().trim(),
      passwordHash,
      preferences: JSON.stringify(preservedPrefs),
      updatedAt: String(Date.now()),
    };
    await Promise.all([
      this.hset(`usuarios:${userId}`, payload),
      this.hset('usuarios:global', payload),
      this.set(`usuario_email:${email.toLowerCase().trim()}`, userId),
    ]);
    this.flushSnapshotSync();
  }

  public async getUserByEmail(email: string): Promise<{ userId: string; email: string; passwordHash: string; preferences: StrategyConfig } | null> {
    const userId = await this.get(`usuario_email:${email.toLowerCase().trim()}`);
    if (!userId) return null;
    return this.getUserById(userId);
  }

  public async getUserById(
    userId: string,
    bypassCache = false
  ): Promise<{ userId: string; email: string; passwordHash: string; preferences: StrategyConfig } | null> {
    const [globalHash, hash] = await Promise.all([
      this.hgetall('usuarios:global', bypassCache),
      this.hgetall(`usuarios:${userId}`, bypassCache),
    ]);

    if (!hash && !globalHash) return null;

    let preferences = { ...DEFAULT_STRATEGY_CONFIG };
    const userTs = Number(hash?.updatedAt || 0);
    const globalTs = Number(globalHash?.updatedAt || 0);
    const prefSource =
      userTs > globalTs
        ? hash?.preferences || globalHash?.preferences
        : globalHash?.preferences || hash?.preferences;
    try {
      if (prefSource) {
        preferences = { ...DEFAULT_STRATEGY_CONFIG, ...JSON.parse(prefSource) };
      }
    } catch {
      preferences = { ...DEFAULT_STRATEGY_CONFIG };
    }
    return {
      userId: hash?.userId || userId,
      email: hash?.email || globalHash?.email || 'operator@bot-okx.io',
      passwordHash: hash?.passwordHash || globalHash?.passwordHash || '',
      preferences,
    };
  }

  public async updateUserStrategyConfig(userId: string, partial: Partial<StrategyConfig>): Promise<StrategyConfig> {
    const user = await this.getUserById(userId, true);
    const merged: StrategyConfig = {
      ...(user?.preferences || DEFAULT_STRATEGY_CONFIG),
      ...partial,
    };
    const serialized = JSON.stringify(merged);
    const updatedAt = String(Date.now());

    await Promise.all([
      this.hset('usuarios:global', { preferences: serialized, updatedAt }),
      this.hset(`usuarios:${userId}`, { preferences: serialized, updatedAt }),
    ]);

    this.flushSnapshotSync();
    return merged;
  }

  public async saveOkxCredentials(
    userId: string,
    mode: TradingMode,
    apiKey: string,
    secretKey: string,
    passphrase: string
  ): Promise<void> {
    const payload = {
      apiKeyEnc: encryptSecret(apiKey.trim()),
      secretKeyEnc: encryptSecret(secretKey.trim()),
      passphraseEnc: encryptSecret(passphrase.trim()),
      updatedAt: String(Date.now()),
    };
    await this.hset(`credenciales:global:${mode}`, payload);
    await this.hset(`credenciales:${userId}:${mode}`, payload);
    if (userId !== 'usr_admin_default') {
      await this.hset(`credenciales:usr_admin_default:${mode}`, payload, undefined, true);
    }
    this.flushSnapshotSync();
  }

  public async getDecryptedOkxCredentials(
    userId: string,
    mode: TradingMode,
    bypassCache = false
  ): Promise<{ apiKey: string; secretKey: string; passphrase: string } | null> {
    const candidateKeys = Array.from(
      new Set([
        `credenciales:${userId}:${mode}`,
        `credenciales:global:${mode}`,
        `credenciales:usr_admin_default:${mode}`,
      ])
    );

    const hashes = await Promise.all(
      candidateKeys.map((key) => this.hgetall(key, bypassCache))
    );

    const validCandidates: Array<{
      hash: Record<string, string>;
      updatedAt: number;
      creds: { apiKey: string; secretKey: string; passphrase: string };
    }> = [];

    for (const hash of hashes) {
      if (hash && hash.apiKeyEnc && hash.secretKeyEnc && hash.passphraseEnc) {
        const apiKey = decryptSecret(hash.apiKeyEnc).trim();
        const secretKey = decryptSecret(hash.secretKeyEnc).trim();
        const passphrase = decryptSecret(hash.passphraseEnc).trim();
        if (apiKey && secretKey && passphrase) {
          validCandidates.push({
            hash,
            updatedAt: Number(hash.updatedAt || 0),
            creds: { apiKey, secretKey, passphrase },
          });
        }
      }
    }

    if (validCandidates.length > 0) {
      validCandidates.sort((a, b) => b.updatedAt - a.updatedAt);
      const newest = validCandidates[0];
      for (const key of candidateKeys) {
        const existing = this.checkExpiry(key);
        const existingTs =
          existing && existing.type === 'hash' && existing.value
            ? Number((existing.value as Record<string, string>).updatedAt || 0)
            : -1;
        if (existingTs < newest.updatedAt) {
          await this.hset(key, newest.hash, undefined, true);
        }
      }
      return newest.creds;
    }

    if (
      mode === 'demo' &&
      process.env.OKX_DEMO_API_KEY &&
      process.env.OKX_DEMO_SECRET_KEY &&
      process.env.OKX_DEMO_PASSPHRASE
    ) {
      return {
        apiKey: process.env.OKX_DEMO_API_KEY.trim(),
        secretKey: process.env.OKX_DEMO_SECRET_KEY.trim(),
        passphrase: process.env.OKX_DEMO_PASSPHRASE.trim(),
      };
    }
    if (
      mode === 'live' &&
      process.env.OKX_LIVE_API_KEY &&
      process.env.OKX_LIVE_SECRET_KEY &&
      process.env.OKX_LIVE_PASSPHRASE
    ) {
      return {
        apiKey: process.env.OKX_LIVE_API_KEY.trim(),
        secretKey: process.env.OKX_LIVE_SECRET_KEY.trim(),
        passphrase: process.env.OKX_LIVE_PASSPHRASE.trim(),
      };
    }
    return null;
  }

  public async saveCronSecret(secret: string): Promise<void> {
    const cleaned = secret.trim();
    if (!cleaned) return;
    await this.hset('config:cron_secret', {
      secretEnc: encryptSecret(cleaned),
      updatedAt: String(Date.now()),
    });
    this.flushSnapshotSync();
  }

  public async getCronSecret(): Promise<string> {
    const envSecret = (process.env.CRON_SECRET || '').trim();
    const hash = await this.hgetall('config:cron_secret');
    if (hash?.secretEnc) {
      const dec = decryptSecret(hash.secretEnc).trim();
      if (dec) return dec;
    }
    return envSecret;
  }

  public async getOkxCredentialsStatus(userId: string): Promise<{
    demoConfigured: boolean;
    demoMaskedKey: string;
    liveConfigured: boolean;
    liveMaskedKey: string;
    telegramConfigured: boolean;
    telegramMaskedToken: string;
    telegramChatId: string;
    cronSecretConfigured: boolean;
    cronSecretMasked: string;
    upstashQuotaExceeded?: boolean;
    upstashQuotaError?: string | null;
    vaultToken?: string;
  }> {
    const [demo, live, tg, cronSecret] = await Promise.all([
      this.getDecryptedOkxCredentials(userId, 'demo'),
      this.getDecryptedOkxCredentials(userId, 'live'),
      this.getDecryptedTelegramConfig(userId),
      this.getCronSecret(),
    ]);
    const tgConfigured = Boolean(tg.botToken && tg.chatId && isValidTelegramTokenFormat(tg.botToken));
    return {
      demoConfigured: Boolean(demo?.apiKey && demo?.secretKey && demo?.passphrase),
      demoMaskedKey: demo?.apiKey ? maskCredential(demo.apiKey) : 'No configurada (Requerida para operar en OKX Demo)',
      liveConfigured: Boolean(live?.apiKey && live?.secretKey && live?.passphrase),
      liveMaskedKey: live?.apiKey ? maskCredential(live.apiKey) : 'No configurada (Opcional si operas en Demo)',
      telegramConfigured: tgConfigured,
      telegramMaskedToken: tg.botToken ? maskCredential(tg.botToken) : 'No configurado',
      telegramChatId: tg.chatId || '',
      cronSecretConfigured: Boolean(cronSecret),
      cronSecretMasked: cronSecret ? maskCredential(cronSecret) : 'No configurado',
      upstashQuotaExceeded: this.isQuotaExceeded(),
      upstashQuotaError: this.lastQuotaError,
      vaultToken: this.exportEncryptedServerVault(userId),
    };
  }

  public async saveTelegramConfig(
    userId: string,
    botToken: string,
    chatId: string,
    events: TelegramEventPreferences
  ): Promise<void> {
    const existingCfg = await this.getDecryptedTelegramConfig(userId, true);
    const [globalHash, userHash, adminHash] = await Promise.all([
      this.hgetall('telegram:global', true),
      this.hgetall(`telegram:${userId}`, true),
      this.hgetall('telegram:usr_admin_default', true),
    ]);

    const existingTokenEnc =
      userHash?.botTokenEnc || globalHash?.botTokenEnc || adminHash?.botTokenEnc || '';
    const existingChatEnc =
      userHash?.chatIdEnc || globalHash?.chatIdEnc || adminHash?.chatIdEnc || '';

    const cleanedToken = sanitizeTelegramToken(botToken);
    const cleanedChatId = sanitizeTelegramChatId(chatId);

    const tokenToStore = cleanedToken ? encryptSecret(cleanedToken) : existingTokenEnc;
    const chatToStore = cleanedChatId ? encryptSecret(cleanedChatId) : existingChatEnc;

    const normalizedEvents: TelegramEventPreferences = {
      tradeOpen: Boolean(events?.tradeOpen ?? existingCfg.events.tradeOpen),
      tradeClose: Boolean(events?.tradeClose ?? existingCfg.events.tradeClose),
      killSwitch: Boolean(events?.killSwitch ?? existingCfg.events.killSwitch),
      criticalError: Boolean(events?.criticalError ?? existingCfg.events.criticalError),
      healthCheckFail: Boolean(events?.healthCheckFail ?? existingCfg.events.healthCheckFail),
      dailySummary: Boolean(events?.dailySummary ?? existingCfg.events.dailySummary),
      strategyRecommendation: Boolean(
        events?.strategyRecommendation ?? existingCfg.events.strategyRecommendation
      ),
      watchlistReview: Boolean(events?.watchlistReview ?? existingCfg.events.watchlistReview),
      lifecycle: Boolean(events?.lifecycle ?? existingCfg.events.lifecycle),
    };

    const payload = {
      botTokenEnc: tokenToStore,
      chatIdEnc: chatToStore,
      events: JSON.stringify(normalizedEvents),
      updatedAt: String(Date.now()),
    };

    await Promise.all([
      this.hset(`telegram:${userId}`, payload),
      this.hset('telegram:global', payload),
      userId !== 'usr_admin_default'
        ? this.hset('telegram:usr_admin_default', payload, undefined, true)
        : Promise.resolve(),
    ]);
    this.flushSnapshotSync();
  }

  public async getDecryptedTelegramConfig(
    userId: string,
    bypassCache = false
  ): Promise<{
    botToken: string;
    chatId: string;
    events: TelegramEventPreferences;
  }> {
    const defaultEvents: TelegramEventPreferences = {
      tradeOpen: true,
      tradeClose: true,
      killSwitch: true,
      criticalError: true,
      healthCheckFail: true,
      dailySummary: false,
      strategyRecommendation: true,
      watchlistReview: true,
      lifecycle: true,
    };

    const [userHash, globalHash, adminHash] = await Promise.all([
      this.hgetall(`telegram:${userId}`, bypassCache),
      this.hgetall('telegram:global', bypassCache),
      userId === 'usr_admin_default'
        ? Promise.resolve(null)
        : this.hgetall('telegram:usr_admin_default', bypassCache),
    ]);

    const candidates = [userHash, globalHash, adminHash].filter(
      (h): h is Record<string, string> => Boolean(h && Object.keys(h).length > 0)
    );
    candidates.sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0));

    const newestWithEvents = candidates.find((c) => Boolean(c.events));
    const eventsJson = newestWithEvents?.events;
    let events: TelegramEventPreferences = { ...defaultEvents };
    if (eventsJson) {
      try {
        const parsed = JSON.parse(eventsJson) as Partial<TelegramEventPreferences>;
        events = {
          tradeOpen: Boolean(parsed.tradeOpen ?? defaultEvents.tradeOpen),
          tradeClose: Boolean(parsed.tradeClose ?? defaultEvents.tradeClose),
          killSwitch: Boolean(parsed.killSwitch ?? defaultEvents.killSwitch),
          criticalError: Boolean(parsed.criticalError ?? defaultEvents.criticalError),
          healthCheckFail: Boolean(parsed.healthCheckFail ?? defaultEvents.healthCheckFail),
          dailySummary: Boolean(parsed.dailySummary ?? defaultEvents.dailySummary),
          strategyRecommendation: Boolean(
            parsed.strategyRecommendation ?? defaultEvents.strategyRecommendation
          ),
          watchlistReview: Boolean(parsed.watchlistReview ?? defaultEvents.watchlistReview),
          lifecycle: Boolean(parsed.lifecycle ?? defaultEvents.lifecycle),
        };
      } catch {
        events = { ...defaultEvents };
      }
    }

    const newestWithToken = candidates.find((c) => Boolean(c.botTokenEnc));
    const newestWithChat = candidates.find((c) => Boolean(c.chatIdEnc));
    const tokenEncSource = newestWithToken?.botTokenEnc || '';
    const chatEncSource = newestWithChat?.chatIdEnc || '';

    const storedToken = sanitizeTelegramToken(
      tokenEncSource ? decryptSecret(tokenEncSource) : ''
    );
    const envToken = sanitizeTelegramToken(process.env.TELEGRAM_BOT_TOKEN || '');

    let botToken = storedToken || envToken;
    if (storedToken && !isValidTelegramTokenFormat(storedToken) && isValidTelegramTokenFormat(envToken)) {
      botToken = envToken;
    }

    const storedChat = sanitizeTelegramChatId(
      chatEncSource ? decryptSecret(chatEncSource) : ''
    );
    const envChat = sanitizeTelegramChatId(process.env.TELEGRAM_CHAT_ID || '');
    const chatId = storedChat || envChat;

    return { botToken, chatId, events };
  }

  public async getTelegramConfig(userId: string, bypassCache = false) {
    return this.getDecryptedTelegramConfig(userId, bypassCache);
  }

  public async saveBotState(data: {
    state: BotState;
    mode: TradingMode;
    lastTransition: number;
    lastActivation: number | null;
    killReason: string | null;
    cooldownUntil: number | null;
    consecutiveLosses: number;
    consecutiveOrderErrors?: number;
    orderTimestamps?: number[];
    failedCandleTicks?: number;
    wsDisconnectedSinceTs?: number | null;
    wsLastMessageTs?: number | null;
    lastProcessedCandleTs: number | null;
    openPositions: Position[];
    activeInstId: string;
    lastAutoAdjustTs?: number;
    lastAutoAdjustRegime?: MarketRegime | null;
  }): Promise<void> {
    await this.hset('estado_bot', {
      state: data.state,
      mode: data.mode,
      lastTransition: String(data.lastTransition),
      lastActivation: data.lastActivation ? String(data.lastActivation) : '',
      killReason: data.killReason || '',
      cooldownUntil: data.cooldownUntil ? String(data.cooldownUntil) : '',
      consecutiveLosses: String(data.consecutiveLosses),
      consecutiveOrderErrors: String(data.consecutiveOrderErrors ?? 0),
      orderTimestamps: JSON.stringify(data.orderTimestamps || []),
      failedCandleTicks: String(data.failedCandleTicks ?? 0),
      wsDisconnectedSinceTs: data.wsDisconnectedSinceTs ? String(data.wsDisconnectedSinceTs) : '',
      wsLastMessageTs: data.wsLastMessageTs ? String(data.wsLastMessageTs) : '',
      lastProcessedCandleTs: data.lastProcessedCandleTs ? String(data.lastProcessedCandleTs) : '',
      openPositions: JSON.stringify(data.openPositions),
      activeInstId: data.activeInstId,
      lastAutoAdjustTs: data.lastAutoAdjustTs ? String(data.lastAutoAdjustTs) : '',
      lastAutoAdjustRegime: data.lastAutoAdjustRegime || '',
      updatedAt: String(Date.now()),
    });
  }

  public async getBotState(bypassCache = false): Promise<{
    state: BotState;
    mode: TradingMode;
    lastTransition: number;
    lastActivation: number | null;
    killReason: string | null;
    cooldownUntil: number | null;
    consecutiveLosses: number;
    consecutiveOrderErrors: number;
    orderTimestamps: number[];
    failedCandleTicks: number;
    wsDisconnectedSinceTs: number | null;
    wsLastMessageTs: number | null;
    lastProcessedCandleTs: number | null;
    openPositions: Position[];
    activeInstId: string;
    lastAutoAdjustTs: number;
    lastAutoAdjustRegime: MarketRegime | null;
  } | null> {
    const hash = await this.hgetall('estado_bot', bypassCache);
    if (!hash || !hash.state) return null;
    let openPositions: Position[] = [];
    let orderTimestamps: number[] = [];
    try {
      if (hash.openPositions) {
        openPositions = JSON.parse(hash.openPositions);
      }
    } catch {
      openPositions = [];
    }
    try {
      if (hash.orderTimestamps) {
        const parsed = JSON.parse(hash.orderTimestamps);
        if (Array.isArray(parsed)) {
          orderTimestamps = parsed.map(Number).filter((n) => !Number.isNaN(n));
        }
      }
    } catch {
      orderTimestamps = [];
    }
    return {
      state: (hash.state as BotState) || 'STOPPED',
      mode: (hash.mode as TradingMode) || 'demo',
      lastTransition: Number(hash.lastTransition || Date.now()),
      lastActivation: hash.lastActivation ? Number(hash.lastActivation) : null,
      killReason: hash.killReason || null,
      cooldownUntil: hash.cooldownUntil ? Number(hash.cooldownUntil) : null,
      consecutiveLosses: Number(hash.consecutiveLosses || 0),
      consecutiveOrderErrors: Number(hash.consecutiveOrderErrors || 0),
      orderTimestamps,
      failedCandleTicks: Number(hash.failedCandleTicks || 0),
      wsDisconnectedSinceTs: hash.wsDisconnectedSinceTs ? Number(hash.wsDisconnectedSinceTs) : null,
      wsLastMessageTs: hash.wsLastMessageTs ? Number(hash.wsLastMessageTs) : null,
      lastProcessedCandleTs: hash.lastProcessedCandleTs ? Number(hash.lastProcessedCandleTs) : null,
      openPositions,
      activeInstId: hash.activeInstId || 'BTC-USDT-SWAP',
      lastAutoAdjustTs: hash.lastAutoAdjustTs ? Number(hash.lastAutoAdjustTs) : 0,
      lastAutoAdjustRegime: (hash.lastAutoAdjustRegime as MarketRegime) || null,
    };
  }

  public async getWatchlist(userId: string, bypassCache = false): Promise<string[]> {
    const validPairsSet = new Set(Object.keys(SECTOR_MAP));
    const filterValid = (items: string[]): string[] =>
      Array.from(
        new Set(
          items
            .map((s) => String(s || '').trim().toUpperCase())
            .filter((s) => validPairsSet.has(s) || /^[A-Z0-9]+-USDT-SWAP$/.test(s))
        )
      );

    const userList = await this.lrange(`watchlist:${userId}`, 0, -1, bypassCache);
    const cleanedUser = filterValid(userList || []);
    if (cleanedUser.length > 0) {
      return cleanedUser;
    }

    const globalList = await this.lrange('watchlist:global', 0, -1, bypassCache);
    const cleanedGlobal = filterValid(globalList || []);
    if (cleanedGlobal.length > 0) {
      return cleanedGlobal;
    }

    if (userId !== 'usr_admin_default') {
      const adminList = await this.lrange('watchlist:usr_admin_default', 0, -1, bypassCache);
      const cleanedAdmin = filterValid(adminList || []);
      if (cleanedAdmin.length > 0) {
        return cleanedAdmin;
      }
    }

    return [...DEFAULT_WATCHLIST];
  }

  public async saveWatchlist(userId: string, instIds: string[]): Promise<string[]> {
    const validPairsSet = new Set(Object.keys(SECTOR_MAP));
    const cleaned = Array.from(
      new Set(
        (Array.isArray(instIds) ? instIds : [])
          .map((s) => String(s || '').trim().toUpperCase())
          .filter((s) => validPairsSet.has(s) || /^[A-Z0-9]+-USDT-SWAP$/.test(s))
      )
    );
    const finalWatchlist = cleaned.length > 0 ? cleaned : [...DEFAULT_WATCHLIST];
    const ttl30Days = 86400 * 30;

    await Promise.all([
      this.replaceList(`watchlist:${userId}`, finalWatchlist, ttl30Days, false),
      this.replaceList('watchlist:global', finalWatchlist, ttl30Days, false),
      userId !== 'usr_admin_default'
        ? this.replaceList('watchlist:usr_admin_default', finalWatchlist, ttl30Days, true)
        : Promise.resolve(),
    ]);
    this.flushSnapshotSync();
    return finalWatchlist;
  }

  public async setWatchlist(userId: string, instIds: string[]): Promise<string[]> {
    return this.saveWatchlist(userId, instIds);
  }

  public async getProposals(userId: string): Promise<StrategyProposal[]> {
    let rawList = await this.lrange('propuestas:global', 0, 99);
    if (!rawList || rawList.length === 0) {
      rawList = await this.lrange(`propuestas:${userId}`, 0, 99);
    }
    const parsed: StrategyProposal[] = [];
    for (const item of rawList) {
      try {
        parsed.push(JSON.parse(item));
      } catch {
        // skip invalid
      }
    }
    return parsed;
  }

  public async addProposal(userId: string, proposal: StrategyProposal): Promise<void> {
    const serialized = JSON.stringify(proposal);
    await this.lpush('propuestas:global', serialized, 100, 86400 * 30);
    await this.lpush(`propuestas:${userId}`, serialized, 100, 86400 * 30);
    this.flushSnapshotSync();
  }

  public async updateProposalStatus(
    userId: string,
    proposalId: string,
    status: 'approved' | 'rejected'
  ): Promise<StrategyProposal | null> {
    const proposals = await this.getProposals(userId);
    let updated: StrategyProposal | null = null;
    const nextList = proposals.map((p) => {
      if (p.id === proposalId) {
        updated = { ...p, status };
        return updated;
      }
      return p;
    });
    if (updated) {
      const serializedList = nextList.map((p) => JSON.stringify(p));
      await this.replaceList('propuestas:global', serializedList, 86400 * 30);
      await this.replaceList(`propuestas:${userId}`, serializedList, 86400 * 30, true);
      this.flushSnapshotSync();
    }
    return updated;
  }

  public async pushLog(entry: LogEntry): Promise<void> {
    const serialized = JSON.stringify(entry);
    await this.lpush('logs_recientes', serialized, 500, 86400 * 365 * 10);
    if (entry.level === 'ERROR' || entry.level === 'KILL') {
      await this.lpush('logs_criticos', serialized, 50, 86400 * 30);
    }
  }

  public async getRecentLogs(limit = 200, bypassCache = false): Promise<LogEntry[]> {
    const [localRaw, criticalRaw] = await Promise.all([
      this.lrange('logs_recientes', 0, limit - 1, bypassCache),
      this.lrange('logs_criticos', 0, Math.min(limit, 50) - 1, bypassCache),
    ]);
    const dedup = new Map<string, LogEntry>();
    for (const r of [...localRaw, ...criticalRaw]) {
      try {
        const parsed = JSON.parse(r) as LogEntry;
        const key = parsed.id || `${parsed.ts}:${parsed.component}:${parsed.message}`;
        if (!dedup.has(key)) {
          dedup.set(key, parsed);
        }
      } catch {
        // ignore
      }
    }
    return Array.from(dedup.values())
      .sort((a, b) => b.ts - a.ts)
      .slice(0, limit);
  }

  public async pushOrder(order: OrderRecord): Promise<void> {
    await this.lpush('ordenes_recientes', JSON.stringify(order), 500, 86400 * 365 * 10);
  }

  public async getRecentOrders(limit = 200, bypassCache = false): Promise<OrderRecord[]> {
    const raw = await this.lrange('ordenes_recientes', 0, limit - 1, bypassCache);
    const out: OrderRecord[] = [];
    for (const r of raw) {
      try {
        out.push(JSON.parse(r));
      } catch {
        // ignore
      }
    }
    return out;
  }

  public async cacheCandles(
    instId: string,
    timeframe: string,
    candles: Candle[],
    ttlSeconds = 900
  ): Promise<void> {
    try {
      const json = JSON.stringify(candles);
      const compressed = zlib.gzipSync(Buffer.from(json, 'utf8')).toString('base64');
      await this.replaceList(`velas_cache:${instId}:${timeframe}`, [compressed], ttlSeconds, true);
    } catch {
      // ignore compression error
    }
  }

  public async getCachedCandles(instId: string, timeframe: string): Promise<Candle[] | null> {
    const list = await this.lrange(`velas_cache:${instId}:${timeframe}`, 0, 0);
    if (!list || list.length === 0) return null;
    try {
      const buf = Buffer.from(list[0], 'base64');
      const decompressed = zlib.gunzipSync(buf).toString('utf8');
      return JSON.parse(decompressed) as Candle[];
    } catch {
      return null;
    }
  }

  public getTodayDateKey(): string {
    // Colombia Time (UTC-5 year-round) so daily P&L resets at midnight Colombia time, not 7:00 PM
    const colombiaNow = new Date(Date.now() - 5 * 60 * 60 * 1000);
    return colombiaNow.toISOString().slice(0, 10);
  }

  public async getDailyStats(
    dateStr = this.getTodayDateKey(),
    bypassCache = false,
    mode: TradingMode = 'demo'
  ): Promise<{
    date: string;
    pnlUsdt: number;
    tradesCount: number;
    winsCount: number;
    lossesCount: number;
    maxDrawdownPercent: number;
    startingBalanceUsdt: number;
  }> {
    let hash = await this.hgetall(`estadisticas_diarias:${mode}:${dateStr}`, bypassCache);
    // Preserve same-day legacy Demo entries created before mode separation; never bleed into live.
    if ((!hash || Object.keys(hash).length === 0) && mode === 'demo') {
      hash = await this.hgetall(`estadisticas_diarias:${dateStr}`, bypassCache);
    }
    return {
      date: dateStr,
      pnlUsdt: Number(hash?.pnlUsdt || 0),
      tradesCount: Number(hash?.tradesCount || 0),
      winsCount: Number(hash?.winsCount || 0),
      lossesCount: Number(hash?.lossesCount || 0),
      maxDrawdownPercent: Number(hash?.maxDrawdownPercent || 0),
      startingBalanceUsdt: hash?.startingBalanceUsdt ? Number(hash.startingBalanceUsdt) : 0,
    };
  }

  public async updateDailyStats(
    deltaPnlUsdt: number,
    isWin: boolean,
    currentDrawdownPercent: number,
    startingBalanceUsdt = 0,
    mode: TradingMode = 'demo'
  ): Promise<void> {
    const dateStr = this.getTodayDateKey();
    const current = await this.getDailyStats(dateStr, true, mode);
    const nextPnl = current.pnlUsdt + deltaPnlUsdt;
    const nextTrades = current.tradesCount + 1;
    const nextWins = current.winsCount + (isWin ? 1 : 0);
    const nextLosses = current.lossesCount + (isWin ? 0 : 1);
    const nextDd = Math.max(current.maxDrawdownPercent, currentDrawdownPercent);

    let resolvedStartBal =
      current.startingBalanceUsdt > 0
        ? current.startingBalanceUsdt
        : startingBalanceUsdt > 0
        ? startingBalanceUsdt
        : 0;
    if (resolvedStartBal <= 0) {
      const known = await this.getLastKnownBalance(mode);
      resolvedStartBal = known && known.totalEqUsdt > 0 ? known.totalEqUsdt : 10000;
    }

    await this.hset(
      `estadisticas_diarias:${mode}:${dateStr}`,
      {
        pnlUsdt: nextPnl.toFixed(4),
        tradesCount: String(nextTrades),
        winsCount: String(nextWins),
        lossesCount: String(nextLosses),
        maxDrawdownPercent: nextDd.toFixed(2),
        startingBalanceUsdt: String(resolvedStartBal),
        updatedAt: String(Date.now()),
      },
      86400 * 365 * 10
    );
  }

  public async saveLastKnownBalance(mode: TradingMode, balance: AccountBalance): Promise<void> {
    if (balance.source !== 'okx_api' || !Number.isFinite(balance.totalEqUsdt) || balance.totalEqUsdt < 0) {
      return;
    }
    const now = Date.now();
    const meta = this.lastBalancePersistMeta.get(mode);
    if (meta && now - meta.ts < 5 * 60_000 && Math.abs(meta.totalEqUsdt - balance.totalEqUsdt) < 1) {
      return;
    }
    this.lastBalancePersistMeta.set(mode, { ts: now, totalEqUsdt: balance.totalEqUsdt });
    await this.hset(
      `ultimo_balance:${mode}`,
      {
        totalEqUsdt: String(balance.totalEqUsdt),
        availEqUsdt: String(balance.availEqUsdt),
        usdtEqUsdt: String(balance.usdtEqUsdt ?? balance.availEqUsdt),
        frozenUsdt: String(balance.frozenUsdt),
        unrealizedPnlUsdt: String(balance.unrealizedPnlUsdt),
        initialDailyBalanceUsdt: String(balance.initialDailyBalanceUsdt),
        updatedAt: String(balance.updatedAt || now),
      },
      86400 * 30
    );
  }

  public async getLastKnownBalance(mode: TradingMode): Promise<AccountBalance | null> {
    const hash = await this.hgetall(`ultimo_balance:${mode}`);
    if (!hash || !hash.updatedAt) return null;
    const totalEqUsdt = Number(hash.totalEqUsdt);
    const availEqUsdt = Number(hash.availEqUsdt);
    if (!Number.isFinite(totalEqUsdt) || !Number.isFinite(availEqUsdt)) return null;
    return {
      totalEqUsdt,
      availEqUsdt,
      usdtEqUsdt: Number.isFinite(Number(hash.usdtEqUsdt)) ? Number(hash.usdtEqUsdt) : availEqUsdt,
      frozenUsdt: Number.isFinite(Number(hash.frozenUsdt)) ? Number(hash.frozenUsdt) : 0,
      unrealizedPnlUsdt: Number.isFinite(Number(hash.unrealizedPnlUsdt)) ? Number(hash.unrealizedPnlUsdt) : 0,
      dailyRealizedPnlUsdt: 0,
      dailyRealizedPnlPercent: 0,
      initialDailyBalanceUsdt: Number.isFinite(Number(hash.initialDailyBalanceUsdt))
        ? Number(hash.initialDailyBalanceUsdt)
        : totalEqUsdt,
      mode,
      source: 'okx_api_error',
      updatedAt: Number(hash.updatedAt) || Date.now(),
    };
  }

  private parseRecentCloseKeys(
    raw?: string
  ): Array<{ id: string; instId?: string; side?: string; ts: number }> {
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  private isDuplicateCloseKey(
    existing: Array<{ id: string; instId?: string; side?: string; ts: number }>,
    candidate: { id?: string; instId?: string; side?: string; ts: number }
  ): boolean {
    return existing.some((entry) => {
      if (candidate.id && entry.id && entry.id === candidate.id) return true;
      const isSyntheticPair =
        Boolean(candidate.id?.startsWith('CLOSE-')) || Boolean(entry.id?.startsWith('CLOSE-'));
      if (
        isSyntheticPair &&
        candidate.instId &&
        candidate.side &&
        entry.instId === candidate.instId &&
        entry.side === candidate.side &&
        Math.abs(entry.ts - candidate.ts) < 25_000
      ) {
        return true;
      }
      return false;
    });
  }

  public async getCumulativeStats(
    mode: TradingMode,
    bypassCache = false
  ): Promise<CumulativeStats> {
    const hash = await this.hgetall(`estadisticas_acumuladas:${mode}`, bypassCache);
    return {
      mode,
      pnlUsdt: Number(hash?.pnlUsdt || 0),
      tradesCount: Number(hash?.tradesCount || 0),
      winsCount: Number(hash?.winsCount || 0),
      lossesCount: Number(hash?.lossesCount || 0),
      updatedAt: Number(hash?.updatedAt || 0),
    };
  }

  public async updateCumulativeStats(
    mode: TradingMode,
    deltaPnlUsdt: number,
    isWin: boolean,
    orderMeta?: { ordId?: string; instId?: string; side?: string; createdAt?: number }
  ): Promise<CumulativeStats> {
    const key = `estadisticas_acumuladas:${mode}`;
    const hash = await this.hgetall(key, true);
    const recentKeys = this.parseRecentCloseKeys(hash?.recentKeys);
    const candidate = {
      id: orderMeta?.ordId || `CLOSE-${Date.now()}`,
      instId: orderMeta?.instId,
      side: orderMeta?.side,
      ts: orderMeta?.createdAt || Date.now(),
    };

    if (orderMeta && this.isDuplicateCloseKey(recentKeys, candidate)) {
      return {
        mode,
        pnlUsdt: Number(hash?.pnlUsdt || 0),
        tradesCount: Number(hash?.tradesCount || 0),
        winsCount: Number(hash?.winsCount || 0),
        lossesCount: Number(hash?.lossesCount || 0),
        updatedAt: Number(hash?.updatedAt || Date.now()),
      };
    }

    const nextPnl = Number(hash?.pnlUsdt || 0) + deltaPnlUsdt;
    const nextTrades = Number(hash?.tradesCount || 0) + 1;
    const nextWins = Number(hash?.winsCount || 0) + (isWin ? 1 : 0);
    const nextLosses = Number(hash?.lossesCount || 0) + (isWin ? 0 : 1);
    const updatedAt = Date.now();
    const nextRecent = [...recentKeys, candidate].slice(-200);

    await this.hset(
      key,
      {
        pnlUsdt: nextPnl.toFixed(4),
        tradesCount: String(nextTrades),
        winsCount: String(nextWins),
        lossesCount: String(nextLosses),
        recentKeys: JSON.stringify(nextRecent),
        seeded: hash?.seeded === '1' ? '1' : '0',
        seededAt: hash?.seededAt || '',
        updatedAt: String(updatedAt),
      },
      86400 * 365 * 10
    );

    return {
      mode,
      pnlUsdt: Number(nextPnl.toFixed(2)),
      tradesCount: nextTrades,
      winsCount: nextWins,
      lossesCount: nextLosses,
      updatedAt,
    };
  }

  public async syncCumulativeStats(
    mode: TradingMode,
    orders: OrderRecord[],
    bypassCache = false
  ): Promise<CumulativeStats> {
    const key = `estadisticas_acumuladas:${mode}`;
    let hash = await this.hgetall(key, bypassCache);
    const closedOrders = orders
      .filter((o) => o.mode === mode && typeof o.pnl === 'number' && Number.isFinite(o.pnl))
      .sort((a, b) => a.createdAt - b.createdAt);

    if (hash?.seeded === '1') {
      const seededAt = Number(hash.seededAt || 0);
      const recentKeys = this.parseRecentCloseKeys(hash.recentKeys);
      const pendingNew = closedOrders.filter(
        (o) =>
          o.createdAt >= seededAt - 60_000 &&
          !this.isDuplicateCloseKey(recentKeys, {
            id: o.ordId,
            instId: o.instId,
            side: o.side,
            ts: o.createdAt,
          })
      );

      if (pendingNew.length === 0) {
        return {
          mode,
          pnlUsdt: Number(Number(hash.pnlUsdt || 0).toFixed(2)),
          tradesCount: Number(hash.tradesCount || 0),
          winsCount: Number(hash.winsCount || 0),
          lossesCount: Number(hash.lossesCount || 0),
          updatedAt: Number(hash.updatedAt || 0),
        };
      }

      if (!bypassCache) {
        hash = await this.hgetall(key, true);
      }
    } else if (!bypassCache) {
      hash = await this.hgetall(key, true);
    }

    const isInitialSeed = hash?.seeded !== '1';
    const seededAt = isInitialSeed ? Date.now() : Number(hash?.seededAt || 0);
    const recentKeys = this.parseRecentCloseKeys(hash?.recentKeys);
    let pnlUsdt = Number(hash?.pnlUsdt || 0);
    let tradesCount = Number(hash?.tradesCount || 0);
    let winsCount = Number(hash?.winsCount || 0);
    let lossesCount = Number(hash?.lossesCount || 0);
    let changed = isInitialSeed;

    for (const ord of closedOrders) {
      if (!isInitialSeed && ord.createdAt < seededAt - 60_000) continue;
      const candidate = {
        id: ord.ordId,
        instId: ord.instId,
        side: ord.side,
        ts: ord.createdAt,
      };
      if (this.isDuplicateCloseKey(recentKeys, candidate)) continue;
      const ordPnl = Number(ord.pnl || 0);
      pnlUsdt += ordPnl;
      tradesCount += 1;
      if (ordPnl >= 0) winsCount += 1;
      else lossesCount += 1;
      recentKeys.push(candidate);
      changed = true;
    }

    const updatedAt = changed ? Date.now() : Number(hash?.updatedAt || 0);
    if (changed) {
      await this.hset(
        key,
        {
          pnlUsdt: pnlUsdt.toFixed(4),
          tradesCount: String(tradesCount),
          winsCount: String(winsCount),
          lossesCount: String(lossesCount),
          recentKeys: JSON.stringify(recentKeys.slice(-200)),
          seeded: '1',
          seededAt: String(seededAt),
          updatedAt: String(updatedAt),
        },
        86400 * 365 * 10
      );
    }

    return {
      mode,
      pnlUsdt: Number(pnlUsdt.toFixed(2)),
      tradesCount,
      winsCount,
      lossesCount,
      updatedAt,
    };
  }

  public async pushAuditLog(entry: AuditEntry): Promise<void> {
    await this.lpush(`audit_log:${entry.userId}`, JSON.stringify(entry), 300, 86400 * 365 * 10);
  }

  public async getAuditLogs(userId: string, limit = 200): Promise<AuditEntry[]> {
    const raw = await this.lrange(`audit_log:${userId}`, 0, limit - 1);
    const out: AuditEntry[] = [];
    for (const r of raw) {
      try {
        out.push(JSON.parse(r));
      } catch {
        // ignore
      }
    }
    return out;
  }

  public async saveLabJob(job: LabJobRecord, ttlSeconds = 300): Promise<void> {
    const effectiveTtl = Math.max(300, ttlSeconds);
    await this.set(`lab_jobs:${job.jobId}`, JSON.stringify(job), effectiveTtl);
  }

  public async getLabJob(jobId: string): Promise<LabJobRecord | null> {
    const key = `lab_jobs:${jobId}`;
    this.negativeCache.delete(key);
    const raw = await this.get(key);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as LabJobRecord;
    } catch {
      return null;
    }
  }

  public async saveGridJob(jobId: string, data: GridJobData, ttlSeconds = 300): Promise<void> {
    const effectiveTtl = Math.max(300, ttlSeconds);
    await this.set(`grid_job:${jobId}`, JSON.stringify(data), effectiveTtl);
  }

  public async getGridJob(jobId: string): Promise<GridJobData | null> {
    const key = `grid_job:${jobId}`;
    this.negativeCache.delete(key);
    const raw = await this.get(key);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as GridJobData;
    } catch {
      return null;
    }
  }

  public async getHealthCheckLastRun(): Promise<{ ts: number; iso: string | null }> {
    const raw = await this.get('health_check:ultima_ejecucion');
    if (!raw) {
      return { ts: 0, iso: null };
    }
    const numeric = Number(raw);
    if (Number.isFinite(numeric) && numeric > 0) {
      return { ts: numeric, iso: new Date(numeric).toISOString() };
    }
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed > 0) {
      return { ts: parsed, iso: raw };
    }
    return { ts: 0, iso: null };
  }

  public async saveHealthCheckResult(
    entry: WeeklyHealthCheckResult
  ): Promise<WeeklyHealthCheckResult[]> {
    const ttl1Year = 86400 * 365;
    await this.set('health_check:ultima_ejecucion', entry.executedAtIso, ttl1Year);
    await this.lpush('health_check:historial', JSON.stringify(entry), 8, ttl1Year);
    this.flushSnapshotSync();
    return this.getHealthCheckHistory();
  }

  public async getHealthCheckHistory(): Promise<WeeklyHealthCheckResult[]> {
    const raw = await this.lrange('health_check:historial', 0, 7);
    const out: WeeklyHealthCheckResult[] = [];
    for (const item of raw) {
      try {
        out.push(JSON.parse(item) as WeeklyHealthCheckResult);
      } catch {
        // skip corrupted record
      }
    }
    return out;
  }

  public async getWatchlistReviewLastRun(): Promise<{ ts: number; iso: string | null }> {
    const raw = await this.get('watchlist_review:ultima_ejecucion');
    if (!raw) {
      return { ts: 0, iso: null };
    }
    const numeric = Number(raw);
    if (Number.isFinite(numeric) && numeric > 0) {
      return { ts: numeric, iso: new Date(numeric).toISOString() };
    }
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed > 0) {
      return { ts: parsed, iso: raw };
    }
    return { ts: 0, iso: null };
  }

  public async saveWatchlistReviewReport(
    report: WatchlistReviewReport
  ): Promise<WatchlistReviewReport[]> {
    const ttl1Year = 86400 * 365;
    await this.set('watchlist_review:ultima_ejecucion', report.executedAtIso, ttl1Year);
    await this.lpush('watchlist_review:historial', JSON.stringify(report), 4, ttl1Year);
    this.flushSnapshotSync();
    return this.getWatchlistReviewHistory();
  }

  public async getWatchlistReviewHistory(): Promise<WatchlistReviewReport[]> {
    const raw = await this.lrange('watchlist_review:historial', 0, 3);
    const out: WatchlistReviewReport[] = [];
    for (const item of raw) {
      try {
        out.push(JSON.parse(item) as WatchlistReviewReport);
      } catch {
        // skip corrupted record
      }
    }
    return out;
  }

  public async getWeeklyWalkForwardLastRun(): Promise<{ ts: number; iso: string | null }> {
    const raw = await this.get('walk_forward_weekly:ultima_ejecucion');
    if (!raw) {
      return { ts: 0, iso: null };
    }
    const numeric = Number(raw);
    if (Number.isFinite(numeric) && numeric > 0) {
      return { ts: numeric, iso: new Date(numeric).toISOString() };
    }
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed > 0) {
      return { ts: parsed, iso: raw };
    }
    return { ts: 0, iso: null };
  }

  public async saveWeeklyWalkForwardResult(
    entry: WeeklyWalkForwardResult
  ): Promise<WeeklyWalkForwardResult[]> {
    const ttl1Year = 86400 * 365;
    await this.set('walk_forward_weekly:ultima_ejecucion', entry.executedAtIso, ttl1Year);
    await this.lpush('walk_forward_weekly:historial', JSON.stringify(entry), 8, ttl1Year);
    this.flushSnapshotSync();
    return this.getWeeklyWalkForwardHistory();
  }

  public async getWeeklyWalkForwardHistory(): Promise<WeeklyWalkForwardResult[]> {
    const raw = await this.lrange('walk_forward_weekly:historial', 0, 7);
    const out: WeeklyWalkForwardResult[] = [];
    for (const item of raw) {
      try {
        out.push(JSON.parse(item) as WeeklyWalkForwardResult);
      } catch {
        // skip corrupted record
      }
    }
    return out;
  }

  public async getCalibrationCheckpoint(
    mode: TradingMode
  ): Promise<CalibrationRollbackCheckpoint | null> {
    const raw = await this.get(`auto_adapt:checkpoint:${mode}`);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as CalibrationRollbackCheckpoint;
    } catch {
      return null;
    }
  }

  public async saveCalibrationCheckpoint(
    mode: TradingMode,
    checkpoint: CalibrationRollbackCheckpoint
  ): Promise<void> {
    const ttl180Days = 86400 * 180;
    await this.set(`auto_adapt:checkpoint:${mode}`, JSON.stringify(checkpoint), ttl180Days);
    this.flushSnapshotSync();
  }

  public async getAdaptiveBlocks(mode: TradingMode): Promise<AdaptiveBlockEntry[]> {
    const raw = await this.get(`auto_adapt:blocks:${mode}`);
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as AdaptiveBlockEntry[]) : [];
    } catch {
      return [];
    }
  }

  public async saveAdaptiveBlocks(
    mode: TradingMode,
    blocks: AdaptiveBlockEntry[]
  ): Promise<void> {
    const ttl90Days = 86400 * 90;
    await this.set(`auto_adapt:blocks:${mode}`, JSON.stringify(blocks), ttl90Days);
    this.flushSnapshotSync();
  }

  public async pushSelfAdaptationEvent(
    mode: TradingMode,
    event: SelfAdaptationEvent
  ): Promise<void> {
    const ttl180Days = 86400 * 180;
    await this.lpush(`auto_adapt:events:${mode}`, JSON.stringify(event), 25, ttl180Days);
    this.flushSnapshotSync();
  }

  public async getSelfAdaptationEvents(mode: TradingMode): Promise<SelfAdaptationEvent[]> {
    const raw = await this.lrange(`auto_adapt:events:${mode}`, 0, 19);
    const out: SelfAdaptationEvent[] = [];
    for (const item of raw) {
      try {
        out.push(JSON.parse(item) as SelfAdaptationEvent);
      } catch {
        // skip corrupted record
      }
    }
    return out;
  }

  /**
   * CRITICAL: When Upstash quota recovers, re-sync all critical keys from local memory to remote.
   * This ensures no data loss during quota outages.
   */
  public async syncCriticalKeysToRemote(): Promise<{ synced: number; failed: number }> {
    if (!this.isRemoteConfigured() || this.isQuotaExceeded()) {
      return { synced: 0, failed: 0 };
    }

    const keysToSync = Array.from(
      new Set([
        'usuarios:global',
        'credenciales:global:demo',
        'credenciales:global:live',
        'telegram:global',
        'watchlist:global',
        'estado_bot',
        'config:cron_secret',
        ...this.pendingRemoteSyncKeys,
      ])
    );

    let synced = 0;
    let failed = 0;

    for (const key of keysToSync) {
      const entry = this.checkExpiry(key);
      if (!entry) {
        this.pendingRemoteSyncKeys.delete(key);
        continue;
      }

      try {
        if (entry.type === 'hash' && entry.value) {
          const hash = entry.value as Record<string, string>;
          const flat: string[] = [];
          for (const [k, v] of Object.entries(hash)) {
            flat.push(k, String(v));
          }
          if (flat.length === 0) {
            this.pendingRemoteSyncKeys.delete(key);
            continue;
          }
          const result = await this.execRemote(['HSET', key, ...flat], true);
          if (result !== null && result !== undefined) {
            this.pendingRemoteSyncKeys.delete(key);
            synced++;
          } else {
            failed++;
          }
        } else if (entry.type === 'list' && Array.isArray(entry.value)) {
          const items = entry.value as string[];
          await this.execRemote(['DEL', key], true);
          if (items.length > 0) {
            const result = await this.execRemote(['RPUSH', key, ...items], true);
            if (result !== null && result !== undefined) {
              this.pendingRemoteSyncKeys.delete(key);
              synced++;
            } else {
              failed++;
            }
          } else {
            this.pendingRemoteSyncKeys.delete(key);
          }
        }
      } catch (err) {
        console.warn(`[Upstash] Deferred sync failed for ${key}:`, (err as Error)?.message || err);
        failed++;
      }
    }

    if (synced > 0) {
      console.log(`[Upstash] ✅ Synced ${synced} critical keys to remote after recovery`);
    }
    if (failed > 0) {
      console.warn(`[Upstash] ⚠️ ${failed} keys remain queued for remote sync`);
    }

    return { synced, failed };
  }
}

export interface GridJobData {
  status: 'running' | 'completed' | 'failed';
  progress: number;
  total: number;
  result: unknown | null;
  error?: string;
}

export interface LabJobRecord {
  jobId: string;
  userId: string;
  type: 'grid-search' | 'walk-forward';
  instId: string;
  status: 'pending' | 'running' | 'completed' | 'failed';
  progress: number;
  stage: string;
  createdAt: number;
  updatedAt: number;
  result?: unknown;
  error?: string;
}

export const upstash = new UpstashRedisService();