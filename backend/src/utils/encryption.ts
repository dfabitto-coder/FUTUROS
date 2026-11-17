import crypto from 'crypto';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12; // 96-bit IV recommended for AES-GCM

function getMasterKey(): Buffer {
  const rawEnv = process.env.ENCRYPTION_MASTER_KEY || '';
  if (/^[0-9a-fA-F]{64}$/.test(rawEnv.trim())) {
    return Buffer.from(rawEnv.trim(), 'hex');
  }
  // Deterministically derive a 256-bit key using SHA-256 if passphrase or fallback is used
  const seed = rawEnv.trim() || 'okx-quant-bot-default-master-key-change-in-production-env';
  return crypto.createHash('sha256').update(seed).digest();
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
 * Never logs or exposes plaintext secrets to the client.
 */
export function decryptSecret(serializedPayload: string): string {
  if (!serializedPayload) return '';
  try {
    const parsed = JSON.parse(serializedPayload) as EncryptedPayload;
    if (!parsed.iv || !parsed.tag || !parsed.ciphertext) {
      return '';
    }
    const key = getMasterKey();
    const iv = Buffer.from(parsed.iv, 'base64');
    const tag = Buffer.from(parsed.tag, 'base64');
    const ciphertext = Buffer.from(parsed.ciphertext, 'base64');

    const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return decrypted.toString('utf8');
  } catch {
    return '';
  }
}

/**
 * Masks sensitive keys for safe UI status display (e.g., "a8f2...91b4")
 */
export function maskCredential(secret: string): string {
  if (!secret || secret.length < 6) return '••••••';
  return `${secret.slice(0, 4)}••••${secret.slice(-4)}`;
}
