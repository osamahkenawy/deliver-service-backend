/**
 * secrets.js — encrypt tenant credentials at rest (AES-256-GCM).
 *
 * Used for keys tenants give us, such as their WhatsApp (Meta) access token.
 * The key comes from SECRETS_KEY (32+ characters), else it is derived from
 * JWT_SECRET, so no new server setting is needed. Changing either one makes
 * stored secrets unreadable: tenants then reconnect, nothing else breaks.
 */
import crypto from 'crypto';
import { config } from '../config.js';

const KEY = crypto.createHash('sha256')
  .update(`${process.env.SECRETS_KEY || config.jwt.secret}:traseallo-tenant-secrets`)
  .digest();

/** → "v1:<iv>:<tag>:<ciphertext>" (base64 parts) */
export function encryptSecret(plain) {
  if (plain === null || plain === undefined || plain === '') return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const enc = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64'), cipher.getAuthTag().toString('base64'), enc.toString('base64')].join(':');
}

/** Returns the plain text, or null when the value is missing or can't be read */
export function decryptSecret(stored) {
  if (!stored || typeof stored !== 'string') return null;
  const [version, iv, tag, data] = stored.split(':');
  if (version !== 'v1' || !iv || !tag || !data) return null;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', KEY, Buffer.from(iv, 'base64'));
    decipher.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}
