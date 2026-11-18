import crypto from 'crypto';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12; // 96-bit IV recommended for AES-GCM

const DEFAULT_SEED = 'okx-quant-bot-default-master-key-change-in-production-env';

function getMasterKey(): Buffer {
  const rawEnv = process.env.ENCRYPTION_MASTER_KEY || '';
  if (/^[0-9a-fA-F]{64}$/.test(rawEnv.trim())) {
    return Buffer.from(rawEnv.trim(), 'hex');
  }
  const seed = rawEnv.trim() || DEFAULT_SEED;
  return crypto.createHash('sha256').update(seed).digest();
}

function getFallbackKeys(): Buffer[] {
  const primary = getMasterKey();
  const defaultKey = crypto.createHash('sha256').update(DEFAULT_SEED).digest();
  if (primary.equals(defaultKey)) {
    return [primary];
  }
  return [primary, defaultKey];
}

export interface EncryptedPayload {
  iv: string;
  tag: string;
  ciphertext: string;
}

/**
 * Encrypts sensitive strings (OKX API Key, Secret, Passphrase, Telegram Bot Token)
 * using AES-256-GCM prior to persisting in Upstash Redis.
 */
export function encryptSecret(plaintext: string): string {
  if (!plaintext) return '';
  const key = getMasterKey();
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);

  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();

  const payload: EncryptedPayload = {
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: encrypted.toString('base64'),
  };
  return JSON.stringify(payload);
}

/**
 * Decrypts AES-256-GCM payload from Upstash Redis in memory.
 * Tries primary ENCRYPTION_MASTER_KEY and fallback key so data shared via Upstash
 * between AI Studio and Render can always be decrypted.
 */
export function decryptSecret(serializedPayload: string): string {
  if (!serializedPayload) return '';
  try {
    const parsed = JSON.parse(serializedPayload) as EncryptedPayload;
    if (!parsed.iv || !parsed.tag || !parsed.ciphertext) {
      return '';
    }
    const iv = Buffer.from(parsed.iv, 'base64');
    const tag = Buffer.from(parsed.tag, 'base64');
    const ciphertext = Buffer.from(parsed.ciphertext, 'base64');

    for (const key of getFallbackKeys()) {
      try {
        const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
        decipher.setAuthTag(tag);
        const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
        return decrypted.toString('utf8');
      } catch {
        // try next key
      }
    }
    return '';
  } catch {
    return '';
  }
}

/**
 * Normalizes a Telegram Bot Token by removing quotes, hidden whitespace,
 * full URL prefixes (https://api.telegram.org/bot...), or duplicate 'bot' prefixes.
 */
export function sanitizeTelegramToken(raw: string): string {
  if (!raw) return '';
  let cleaned = raw
    .replace(/[\u200B-\u200D\uFEFF\r\n\t]/g, '')
    .trim()
    .replace(/^["']+|["']+$/g, '')
    .trim();

  // If user pasted full URL e.g. https://api.telegram.org/bot123456:ABC/sendMessage
  const urlMatch = cleaned.match(/api\.telegram\.org\/bot([^/\s]+)/i);
  if (urlMatch && urlMatch[1]) {
    cleaned = urlMatch[1];
  }

  // Remove accidental spaces around colon
  cleaned = cleaned.replace(/\s*:\s*/, ':');

  // If user prefixed with "bot" before digits (e.g. "bot123456789:AAH...")
  if (/^bot\d+:/i.test(cleaned)) {
    cleaned = cleaned.replace(/^bot/i, '');
  }

  return cleaned.trim();
}

/**
 * Normalizes a Telegram Chat ID by removing quotes and whitespace.
 */
export function sanitizeTelegramChatId(raw: string): string {
  if (!raw) return '';
  return raw
    .replace(/[\u200B-\u200D\uFEFF\r\n\t]/g, '')
    .trim()
    .replace(/^["']+|["']+$/g, '')
    .trim();
}

/**
 * Validates that a Telegram Bot Token matches @BotFather's format: <digits>:<alphanumeric/dash/underscore>
 */
export function isValidTelegramTokenFormat(token: string): boolean {
  const cleaned = sanitizeTelegramToken(token);
  return /^\d{6,15}:[A-Za-z0-9_-]{20,}$/.test(cleaned);
}

/**
 * Masks sensitive keys for safe UI status display (e.g., "a8f2...91b4")
 */
export function maskCredential(secret: string): string {
  if (!secret || secret.length < 6) return '••••••';
  return `${secret.slice(0, 4)}••••${secret.slice(-4)}`;
}
