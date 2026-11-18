import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import {
  AuditEntry,
  BotState,
  Candle,
  LogEntry,
  OrderRecord,
  Position,
  StrategyConfig,
  StrategyProposal,
  TelegramEventPreferences,
  TradingMode,
} from '../types/index.js';
import { DEFAULT_STRATEGY_CONFIG, DEFAULT_WATCHLIST } from '../config/strategy.config.js';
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
}

const SNAPSHOT_FILE = path.resolve(process.cwd(), '.upstash-redis-store.json');

export class UpstashRedisService {
  private restUrl = '';
  private restToken = '';
  private memoryStore: Map<string, StoredValue> = new Map();
  private connected = true;
  private lastPingTs = Date.now();
  private saveTimer: NodeJS.Timeout | null = null;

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

  public isHealthy(): boolean {
    return this.connected;
  }

  private loadLocalSnapshot(): void {
    try {
      if (fs.existsSync(SNAPSHOT_FILE)) {
        const raw = fs.readFileSync(SNAPSHOT_FILE, 'utf8');
        const parsed = JSON.parse(raw) as Record<string, StoredValue>;
        const now = Date.now();
        for (const [k, v] of Object.entries(parsed)) {
          if (!v.expiresAt || v.expiresAt > now) {
            this.memoryStore.set(k, v);
          }
        }
      }
    } catch {
      // Ignore corrupt snapshot and start clean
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
    try {
      const obj: Record<string, StoredValue> = {};
      const now = Date.now();
      for (const [k, v] of this.memoryStore.entries()) {
        if (!v.expiresAt || v.expiresAt > now) {
          obj[k] = v;
        }
      }
      fs.writeFileSync(SNAPSHOT_FILE, JSON.stringify(obj, null, 2), 'utf8');
    } catch {
      // Ignore write error in read-only serverless environments
    }
  }

  private async execRemote(command: unknown[]): Promise<unknown> {
    if (!this.isRemoteConfigured()) return null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await fetch(this.restUrl, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${this.restToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(command),
        });
        if (!res.ok) {
          if (attempt === 0) continue;
          this.connected = true;
          return null;
        }
        this.connected = true;
        this.lastPingTs = Date.now();
        const data = (await res.json()) as { result: unknown };
        return data.result;
      } catch {
        if (attempt === 0) continue;
        this.connected = true;
        return null;
      }
    }
    return null;
  }

  public async ping(): Promise<{ ok: boolean; mode: 'upstash_remote' | 'upstash_embedded'; latencyMs: number }> {
    const start = Date.now();
    if (this.isRemoteConfigured()) {
      const res = await this.execRemote(['PING']);
      if (res === 'PONG') {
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

  // Generic Redis Primitives (String, Hash, List + TTL)
  public async set(key: string, value: string, ttlSeconds?: number): Promise<void> {
    const expiresAt = ttlSeconds ? Date.now() + ttlSeconds * 1000 : undefined;
    this.memoryStore.set(key, { type: 'string', value, expiresAt });
    this.scheduleSnapshotSave();
    if (this.isRemoteConfigured()) {
      if (ttlSeconds) {
        await this.execRemote(['SET', key, value, 'EX', ttlSeconds]);
      } else {
        await this.execRemote(['SET', key, value]);
      }
    }
  }

  public async get(key: string): Promise<string | null> {
    if (this.isRemoteConfigured()) {
      const remote = await this.execRemote(['GET', key]);
      if (typeof remote === 'string') {
        this.memoryStore.set(key, { type: 'string', value: remote });
        return remote;
      }
    }
    const entry = this.checkExpiry(key);
    return entry && entry.type === 'string' ? (entry.value as string) : null;
  }

  public async del(key: string): Promise<void> {
    this.memoryStore.delete(key);
    this.scheduleSnapshotSave();
    if (this.isRemoteConfigured()) {
      await this.execRemote(['DEL', key]);
    }
  }

  public async hset(key: string, fields: Record<string, string>, ttlSeconds?: number): Promise<void> {
    const existing = this.checkExpiry(key);
    const currentHash =
      existing && existing.type === 'hash'
        ? { ...(existing.value as Record<string, string>) }
        : {};
    for (const [k, v] of Object.entries(fields)) {
      currentHash[k] = String(v);
    }
    const expiresAt = ttlSeconds ? Date.now() + ttlSeconds * 1000 : existing?.expiresAt;
    this.memoryStore.set(key, { type: 'hash', value: currentHash, expiresAt });
    this.scheduleSnapshotSave();

    if (this.isRemoteConfigured()) {
      const flat: string[] = [];
      for (const [k, v] of Object.entries(fields)) {
        flat.push(k, String(v));
      }
      await this.execRemote(['HSET', key, ...flat]);
      if (ttlSeconds) {
        await this.execRemote(['EXPIRE', key, ttlSeconds]);
      }
    }
  }

  public async hgetall(key: string): Promise<Record<string, string> | null> {
    if (this.isRemoteConfigured()) {
      const remote = await this.execRemote(['HGETALL', key]);
      if (Array.isArray(remote) && remote.length > 0) {
        const result: Record<string, string> = {};
        for (let i = 0; i < remote.length; i += 2) {
          result[String(remote[i])] = String(remote[i + 1]);
        }
        this.memoryStore.set(key, { type: 'hash', value: result });
        return result;
      }
      if (remote && typeof remote === 'object' && !Array.isArray(remote)) {
        const entries = Object.entries(remote as Record<string, unknown>);
        if (entries.length > 0) {
          const result: Record<string, string> = {};
          for (const [k, v] of entries) {
            result[k] = String(v);
          }
          this.memoryStore.set(key, { type: 'hash', value: result });
          return result;
        }
      }
    }
    const entry = this.checkExpiry(key);
    if (!entry || entry.type !== 'hash') return null;
    return { ...(entry.value as Record<string, string>) };
  }

  public async lpush(key: string, item: string, maxLen: number, ttlSeconds?: number): Promise<void> {
    const existing = this.checkExpiry(key);
    const list = existing && existing.type === 'list' ? [...(existing.value as string[])] : [];
    list.unshift(item);
    const trimmed = list.slice(0, maxLen);
    const expiresAt = ttlSeconds ? Date.now() + ttlSeconds * 1000 : existing?.expiresAt;
    this.memoryStore.set(key, { type: 'list', value: trimmed, expiresAt });
    this.scheduleSnapshotSave();

    if (this.isRemoteConfigured()) {
      await this.execRemote(['LPUSH', key, item]);
      await this.execRemote(['LTRIM', key, 0, maxLen - 1]);
      if (ttlSeconds) {
        await this.execRemote(['EXPIRE', key, ttlSeconds]);
      }
    }
  }

  public async lrange(key: string, start = 0, stop = -1): Promise<string[]> {
    if (this.isRemoteConfigured()) {
      const remote = await this.execRemote(['LRANGE', key, start, stop]);
      if (Array.isArray(remote) && remote.length > 0) {
        return remote.map(String);
      }
    }
    const entry = this.checkExpiry(key);
    if (!entry || entry.type !== 'list') return [];
    const list = entry.value as string[];
    if (stop === -1) return list.slice(start);
    return list.slice(start, stop + 1);
  }

  public async replaceList(key: string, items: string[], ttlSeconds?: number): Promise<void> {
    const expiresAt = ttlSeconds ? Date.now() + ttlSeconds * 1000 : undefined;
    this.memoryStore.set(key, { type: 'list', value: [...items], expiresAt });
    this.scheduleSnapshotSave();
    if (this.isRemoteConfigured()) {
      await this.execRemote(['DEL', key]);
      if (items.length > 0) {
        await this.execRemote(['RPUSH', key, ...items]);
        if (ttlSeconds) {
          await this.execRemote(['EXPIRE', key, ttlSeconds]);
        }
      }
    }
  }

  // ============================================================================
  // DOMAIN KEYS REQUIRED BY SPECIFICATION
  // ============================================================================

  // 1. sesiones:<sessionId> (TTL de sesión)
  public async saveSession(sessionId: string, data: { userId: string; email: string; createdAt: number }, ttlSeconds = 86400 * 30): Promise<void> {
    await this.set(`sesiones:${sessionId}`, JSON.stringify(data), ttlSeconds);
    if (data.userId && data.userId !== 'usr_admin_default') {
      await this.set('ultimo_usuario_activo', data.userId);
    }
    this.flushSnapshotSync();
  }

  public async getSession(sessionId: string): Promise<{ userId: string; email: string; createdAt: number } | null> {
    const raw = await this.get(`sesiones:${sessionId}`);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as { userId: string; email: string; createdAt: number };
      if (parsed?.userId && parsed.userId !== 'usr_admin_default') {
        void this.set('ultimo_usuario_activo', parsed.userId);
      }
      return parsed;
    } catch {
      return null;
    }
  }

  public async deleteSession(sessionId: string): Promise<void> {
    await this.del(`sesiones:${sessionId}`);
    this.flushSnapshotSync();
  }

  // 2. usuarios:<userId> (hash: email, hash contraseña, preferencias)
  public async saveUser(userId: string, email: string, passwordHash: string, preferences: StrategyConfig = DEFAULT_STRATEGY_CONFIG): Promise<void> {
    const existingGlobal = await this.hgetall('usuarios:global');
    const existingUser = await this.hgetall(`usuarios:${userId}`);
    let preservedPrefs = preferences;
    const rawExistingPrefs = existingUser?.preferences || existingGlobal?.preferences;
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
    await this.hset(`usuarios:${userId}`, payload);
    if (!existingGlobal?.preferences) {
      await this.hset('usuarios:global', {
        preferences: JSON.stringify(preservedPrefs),
        updatedAt: String(Date.now()),
      });
    }
    await this.set(`usuario_email:${email.toLowerCase().trim()}`, userId);
    if (userId && userId !== 'usr_admin_default') {
      await this.set('ultimo_usuario_activo', userId);
    }
    this.flushSnapshotSync();
  }

  public async getUserByEmail(email: string): Promise<{ userId: string; email: string; passwordHash: string; preferences: StrategyConfig } | null> {
    const userId = await this.get(`usuario_email:${email.toLowerCase().trim()}`);
    if (!userId) return null;
    if (userId !== 'usr_admin_default') {
      void this.set('ultimo_usuario_activo', userId);
    }
    return this.getUserById(userId);
  }

  public async getUserById(userId: string): Promise<{ userId: string; email: string; passwordHash: string; preferences: StrategyConfig } | null> {
    if (userId && userId !== 'usr_admin_default') {
      void this.set('ultimo_usuario_activo', userId);
    }
    const hash = await this.hgetall(`usuarios:${userId}`);
    const globalHash = await this.hgetall('usuarios:global');
    const adminHash = userId !== 'usr_admin_default' ? await this.hgetall('usuarios:usr_admin_default') : null;

    if (!hash && !globalHash && !adminHash) return null;

    let preferences = { ...DEFAULT_STRATEGY_CONFIG };
    const prefSource = globalHash?.preferences || hash?.preferences || adminHash?.preferences;
    try {
      if (prefSource) {
        preferences = { ...DEFAULT_STRATEGY_CONFIG, ...JSON.parse(prefSource) };
      }
    } catch {
      preferences = { ...DEFAULT_STRATEGY_CONFIG };
    }
    return {
      userId: hash?.userId || userId,
      email: hash?.email || adminHash?.email || 'operator@bot-okx.io',
      passwordHash: hash?.passwordHash || adminHash?.passwordHash || '',
      preferences,
    };
  }

  public async updateUserStrategyConfig(userId: string, partial: Partial<StrategyConfig>): Promise<StrategyConfig> {
    const user = await this.getUserById(userId);
    const merged: StrategyConfig = {
      ...(user?.preferences || DEFAULT_STRATEGY_CONFIG),
      ...partial,
    };
    const serialized = JSON.stringify(merged);
    const updatedAt = String(Date.now());
    await this.hset(`usuarios:${userId}`, {
      preferences: serialized,
      updatedAt,
    });
    await this.hset('usuarios:global', {
      preferences: serialized,
      updatedAt,
    });
    if (userId !== 'usr_admin_default') {
      await this.hset('usuarios:usr_admin_default', {
        preferences: serialized,
        updatedAt,
      });
    }
    this.flushSnapshotSync();
    return merged;
  }

  // 3. credenciales:<userId>:<mode> (hash cifrado AES-256-GCM: API Key, Secret, Passphrase de OKX)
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
    if (userId && userId !== 'usr_admin_default') {
      await this.set('ultimo_usuario_activo', userId);
    }
    await this.hset(`credenciales:${userId}:${mode}`, payload);
    await this.hset(`credenciales:global:${mode}`, payload);
    if (userId !== 'usr_admin_default') {
      await this.hset(`credenciales:usr_admin_default:${mode}`, payload);
    }
    this.flushSnapshotSync();
  }

  public async getDecryptedOkxCredentials(
    userId: string,
    mode: TradingMode
  ): Promise<{ apiKey: string; secretKey: string; passphrase: string } | null> {
    if (userId && userId !== 'usr_admin_default') {
      void this.set('ultimo_usuario_activo', userId);
    }

    const candidateKeys: string[] = [];
    const addCandidate = (k: string) => {
      if (!candidateKeys.includes(k)) candidateKeys.push(k);
    };

    if (userId) addCandidate(`credenciales:${userId}:${mode}`);
    addCandidate(`credenciales:global:${mode}`);
    addCandidate(`credenciales:usr_admin_default:${mode}`);

    const lastActiveUser = await this.get('ultimo_usuario_activo');
    if (lastActiveUser) {
      addCandidate(`credenciales:${lastActiveUser}:${mode}`);
    }

    for (const key of candidateKeys) {
      const hash = await this.hgetall(key);
      if (hash && hash.apiKeyEnc && hash.secretKeyEnc && hash.passphraseEnc) {
        const apiKey = decryptSecret(hash.apiKeyEnc).trim();
        const secretKey = decryptSecret(hash.secretKeyEnc).trim();
        const passphrase = decryptSecret(hash.passphraseEnc).trim();
        if (apiKey && secretKey && passphrase) {
          // Self-heal global & default operator keys so background cron jobs and snapshots always find them
          if (key !== `credenciales:global:${mode}`) {
            void this.hset(`credenciales:global:${mode}`, hash);
            void this.hset(`credenciales:usr_admin_default:${mode}`, hash);
          }
          return { apiKey, secretKey, passphrase };
        }
      }
    }

    // Check environment fallback if user hasn't stored credentials in UI yet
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
  }> {
    if (userId && userId !== 'usr_admin_default') {
      await this.set('ultimo_usuario_activo', userId);
    }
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
    };
  }

  // 4. telegram:<userId> (hash cifrado AES-256-GCM: Bot Token, Chat ID, preferencias de eventos)
  public async saveTelegramConfig(
    userId: string,
    botToken: string,
    chatId: string,
    events: TelegramEventPreferences
  ): Promise<void> {
    if (userId && userId !== 'usr_admin_default') {
      await this.set('ultimo_usuario_activo', userId);
    }
    const userHash = await this.hgetall(`telegram:${userId}`);
    const globalHash = await this.hgetall('telegram:global');
    const adminHash = await this.hgetall('telegram:usr_admin_default');

    const existingTokenEnc =
      userHash?.botTokenEnc || globalHash?.botTokenEnc || adminHash?.botTokenEnc || '';
    const existingChatEnc =
      userHash?.chatIdEnc || globalHash?.chatIdEnc || adminHash?.chatIdEnc || '';

    const cleanedToken = sanitizeTelegramToken(botToken);
    const cleanedChatId = sanitizeTelegramChatId(chatId);

    const tokenToStore = cleanedToken ? encryptSecret(cleanedToken) : existingTokenEnc;
    const chatToStore = cleanedChatId ? encryptSecret(cleanedChatId) : existingChatEnc;

    const payload = {
      botTokenEnc: tokenToStore,
      chatIdEnc: chatToStore,
      events: JSON.stringify(events),
      updatedAt: String(Date.now()),
    };

    await this.hset(`telegram:${userId}`, payload);
    await this.hset('telegram:global', payload);
    if (userId !== 'usr_admin_default') {
      await this.hset('telegram:usr_admin_default', payload);
    }
    this.flushSnapshotSync();
  }

  public async getDecryptedTelegramConfig(userId: string): Promise<{
    botToken: string;
    chatId: string;
    events: TelegramEventPreferences;
  }> {
    const defaultEvents: TelegramEventPreferences = {
      tradeOpen: true,
      tradeClose: true,
      killSwitch: true,
      criticalError: false,
      healthCheckFail: false,
      dailySummary: false,
      strategyRecommendation: false,
      lifecycle: false,
    };

    const userHash = await this.hgetall(`telegram:${userId}`);
    const globalHash = await this.hgetall('telegram:global');
    const adminHash = await this.hgetall('telegram:usr_admin_default');
    let lastUserHash: Record<string, string> | null = null;
    if (!userHash?.botTokenEnc && !globalHash?.botTokenEnc && !adminHash?.botTokenEnc) {
      const lastActiveUser = await this.get('ultimo_usuario_activo');
      if (lastActiveUser && lastActiveUser !== userId) {
        lastUserHash = await this.hgetall(`telegram:${lastActiveUser}`);
      }
    }

    // Read events from the most recent saved preferences across global/user/admin
    const eventsJson =
      globalHash?.events || userHash?.events || adminHash?.events || lastUserHash?.events;
    let events = { ...defaultEvents };
    if (eventsJson) {
      try {
        events = { ...defaultEvents, ...JSON.parse(eventsJson) };
      } catch {
        events = { ...defaultEvents };
      }
    }

    const tokenEncSource =
      userHash?.botTokenEnc ||
      globalHash?.botTokenEnc ||
      adminHash?.botTokenEnc ||
      lastUserHash?.botTokenEnc ||
      '';
    const chatEncSource =
      userHash?.chatIdEnc ||
      globalHash?.chatIdEnc ||
      adminHash?.chatIdEnc ||
      lastUserHash?.chatIdEnc ||
      '';

    if (tokenEncSource && chatEncSource && !globalHash?.botTokenEnc) {
      const healPayload = {
        botTokenEnc: tokenEncSource,
        chatIdEnc: chatEncSource,
        events: JSON.stringify(events),
        updatedAt: String(Date.now()),
      };
      void this.hset('telegram:global', healPayload);
      void this.hset('telegram:usr_admin_default', healPayload);
    }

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

  // 5. estado_bot (hash: state, lastTransition, lastActivation, mode, openPositions, etc.)
  public async saveBotState(data: {
    state: BotState;
    mode: TradingMode;
    lastTransition: number;
    lastActivation: number | null;
    killReason: string | null;
    cooldownUntil: number | null;
    consecutiveLosses: number;
    lastProcessedCandleTs: number | null;
    openPositions: Position[];
    activeInstId: string;
  }): Promise<void> {
    await this.hset('estado_bot', {
      state: data.state,
      mode: data.mode,
      lastTransition: String(data.lastTransition),
      lastActivation: data.lastActivation ? String(data.lastActivation) : '',
      killReason: data.killReason || '',
      cooldownUntil: data.cooldownUntil ? String(data.cooldownUntil) : '',
      consecutiveLosses: String(data.consecutiveLosses),
      lastProcessedCandleTs: data.lastProcessedCandleTs ? String(data.lastProcessedCandleTs) : '',
      openPositions: JSON.stringify(data.openPositions),
      activeInstId: data.activeInstId,
      updatedAt: String(Date.now()),
    });
  }

  public async getBotState(): Promise<{
    state: BotState;
    mode: TradingMode;
    lastTransition: number;
    lastActivation: number | null;
    killReason: string | null;
    cooldownUntil: number | null;
    consecutiveLosses: number;
    lastProcessedCandleTs: number | null;
    openPositions: Position[];
    activeInstId: string;
  } | null> {
    const hash = await this.hgetall('estado_bot');
    if (!hash || !hash.state) return null;
    let openPositions: Position[] = [];
    try {
      if (hash.openPositions) {
        openPositions = JSON.parse(hash.openPositions);
      }
    } catch {
      openPositions = [];
    }
    return {
      state: (hash.state as BotState) || 'STOPPED',
      mode: (hash.mode as TradingMode) || 'demo',
      lastTransition: Number(hash.lastTransition || Date.now()),
      lastActivation: hash.lastActivation ? Number(hash.lastActivation) : null,
      killReason: hash.killReason || null,
      cooldownUntil: hash.cooldownUntil ? Number(hash.cooldownUntil) : null,
      consecutiveLosses: Number(hash.consecutiveLosses || 0),
      lastProcessedCandleTs: hash.lastProcessedCandleTs ? Number(hash.lastProcessedCandleTs) : null,
      openPositions,
      activeInstId: hash.activeInstId || 'BTC-USDT-SWAP',
    };
  }

  // 6. watchlist:<userId> (lista de instIds)
  public async getWatchlist(userId: string): Promise<string[]> {
    const globalList = await this.lrange('watchlist:global', 0, -1);
    if (globalList && globalList.length > 0) {
      return globalList;
    }
    const list = await this.lrange(`watchlist:${userId}`, 0, -1);
    if (!list || list.length === 0) {
      await this.replaceList(`watchlist:${userId}`, DEFAULT_WATCHLIST);
      await this.replaceList('watchlist:global', DEFAULT_WATCHLIST);
      return [...DEFAULT_WATCHLIST];
    }
    return list;
  }

  public async setWatchlist(userId: string, instIds: string[]): Promise<string[]> {
    const cleaned = Array.from(new Set(instIds.map((s) => s.trim().toUpperCase()).filter(Boolean)));
    const finalWatchlist = cleaned.length > 0 ? cleaned : DEFAULT_WATCHLIST;
    await this.replaceList(`watchlist:${userId}`, finalWatchlist);
    await this.replaceList('watchlist:global', finalWatchlist);
    if (userId !== 'usr_admin_default') {
      await this.replaceList('watchlist:usr_admin_default', finalWatchlist);
    }
    this.flushSnapshotSync();
    return finalWatchlist;
  }

  // 7. propuestas:<userId> (lista de propuestas de parámetros/estrategia)
  public async getProposals(userId: string): Promise<StrategyProposal[]> {
    let rawList = await this.lrange(`propuestas:${userId}`, 0, 99);
    if (!rawList || rawList.length === 0) {
      rawList = await this.lrange('propuestas:global', 0, 99);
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
    await this.lpush(`propuestas:${userId}`, serialized, 100, 86400 * 30);
    await this.lpush('propuestas:global', serialized, 100, 86400 * 30);
    if (userId !== 'usr_admin_default') {
      await this.lpush('propuestas:usr_admin_default', serialized, 100, 86400 * 30);
    }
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
      await this.replaceList(`propuestas:${userId}`, serializedList, 86400 * 30);
      await this.replaceList('propuestas:global', serializedList, 86400 * 30);
      if (userId !== 'usr_admin_default') {
        await this.replaceList('propuestas:usr_admin_default', serializedList, 86400 * 30);
      }
      this.flushSnapshotSync();
    }
    return updated;
  }

  // 8. logs_recientes (lista con TTL, últimos 1000 eventos)
  public async pushLog(entry: LogEntry): Promise<void> {
    await this.lpush('logs_recientes', JSON.stringify(entry), 1000, 86400 * 7);
  }

  public async getRecentLogs(limit = 200): Promise<LogEntry[]> {
    const raw = await this.lrange('logs_recientes', 0, limit - 1);
    const out: LogEntry[] = [];
    for (const r of raw) {
      try {
        out.push(JSON.parse(r));
      } catch {
        // ignore
      }
    }
    return out;
  }

  // 9. ordenes_recientes (lista con TTL, últimas 500 órdenes)
  public async pushOrder(order: OrderRecord): Promise<void> {
    await this.lpush('ordenes_recientes', JSON.stringify(order), 500, 86400 * 30);
  }

  public async getRecentOrders(limit = 200): Promise<OrderRecord[]> {
    const raw = await this.lrange('ordenes_recientes', 0, limit - 1);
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

  // 10. velas_cache:<instId>:<timeframe> (lista comprimida GZIP en Base64, TTL 15 min)
  public async cacheCandles(instId: string, timeframe: string, candles: Candle[]): Promise<void> {
    try {
      const json = JSON.stringify(candles);
      const compressed = zlib.gzipSync(Buffer.from(json, 'utf8')).toString('base64');
      await this. replaceList(`velas_cache:${instId}:${timeframe}`, [compressed], 900);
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

  // 11. estadisticas_diarias:<fecha> (hash: P&L, trades, drawdown)
  public getTodayDateKey(): string {
    return new Date().toISOString().slice(0, 10);
  }

  public async getDailyStats(dateStr = this.getTodayDateKey()): Promise<{
    date: string;
    pnlUsdt: number;
    tradesCount: number;
    winsCount: number;
    lossesCount: number;
    maxDrawdownPercent: number;
    startingBalanceUsdt: number;
  }> {
    const hash = await this.hgetall(`estadisticas_diarias:${dateStr}`);
    return {
      date: dateStr,
      pnlUsdt: Number(hash?.pnlUsdt || 0),
      tradesCount: Number(hash?.tradesCount || 0),
      winsCount: Number(hash?.winsCount || 0),
      lossesCount: Number(hash?.lossesCount || 0),
      maxDrawdownPercent: Number(hash?.maxDrawdownPercent || 0),
      startingBalanceUsdt: Number(hash?.startingBalanceUsdt || 10000),
    };
  }

  public async updateDailyStats(
    deltaPnlUsdt: number,
    isWin: boolean,
    currentDrawdownPercent: number,
    startingBalanceUsdt = 10000
  ): Promise<void> {
    const dateStr = this.getTodayDateKey();
    const current = await this.getDailyStats(dateStr);
    const nextPnl = current.pnlUsdt + deltaPnlUsdt;
    const nextTrades = current.tradesCount + 1;
    const nextWins = current.winsCount + (isWin ? 1 : 0);
    const nextLosses = current.lossesCount + (isWin ? 0 : 1);
    const nextDd = Math.max(current.maxDrawdownPercent, currentDrawdownPercent);

    await this.hset(
      `estadisticas_diarias:${dateStr}`,
      {
        pnlUsdt: nextPnl.toFixed(4),
        tradesCount: String(nextTrades),
        winsCount: String(nextWins),
        lossesCount: String(nextLosses),
        maxDrawdownPercent: nextDd.toFixed(2),
        startingBalanceUsdt: String(current.startingBalanceUsdt || startingBalanceUsdt),
      },
      86400 * 90
    );
  }

  // 12. audit_log:<userId> (lista con TTL, acciones del usuario)
  public async pushAuditLog(entry: AuditEntry): Promise<void> {
    await this.lpush(`audit_log:${entry.userId}`, JSON.stringify(entry), 500, 86400 * 90);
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

  // 13. lab_jobs:<jobId> (estado y progreso de trabajos asíncronos de Grid Search y Walk-Forward)
  public async saveLabJob(job: LabJobRecord, ttlSeconds = 3600): Promise<void> {
    await this.set(`lab_jobs:${job.jobId}`, JSON.stringify(job), ttlSeconds);
  }

  public async getLabJob(jobId: string): Promise<LabJobRecord | null> {
    const raw = await this.get(`lab_jobs:${jobId}`);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as LabJobRecord;
    } catch {
      return null;
    }
  }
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

