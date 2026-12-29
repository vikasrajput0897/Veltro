import crypto from 'node:crypto';
import { env } from '../config/env.js';

function getEncryptionKey(): Buffer {
  const hex = env.DATA_ENCRYPTION_KEY.trim();
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
    return crypto.createHash('sha256').update(hex).digest();
  }
  return Buffer.from(hex, 'hex');
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const [salt, keyHex] = storedHash.split(':');
  if (!salt || !keyHex) return false;
  const derived = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(keyHex, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

export function sha256Hex(input: string | Buffer): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

export function encryptString(plaintext: string): string {
  const key = getEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${tag.toString('hex')}:${ciphertext.toString('hex')}`;
}

export function decryptString(payload: string): string {
  const [ivHex, tagHex, dataHex] = payload.split(':');
  if (!ivHex || !tagHex || !dataHex) throw new Error('Invalid encrypted payload format');
  const key = getEncryptionKey();
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  return Buffer.concat([decipher.update(Buffer.from(dataHex, 'hex')), decipher.final()]).toString(
    'utf8'
  );
}

export function encryptBuffer(data: Buffer): { ciphertext: Buffer; ivHex: string; tagHex: string } {
  const key = getEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(data), cipher.final()]);
  return { ciphertext, ivHex: iv.toString('hex'), tagHex: cipher.getAuthTag().toString('hex') };
}

export function decryptBuffer(ciphertext: Buffer, ivHex: string, tagHex: string): Buffer {
  const key = getEncryptionKey();
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

export function signHmacSha256(secret: string, rawPayload: string | Buffer): string {
  return crypto.createHmac('sha256', secret).update(rawPayload).digest('hex');
}

export function verifyHmacSha256(
  secret: string,
  rawPayload: string | Buffer,
  providedSignatureHex: string
): boolean {
  const normalized = providedSignatureHex.replace(/^sha256=/i, '').trim();
  if (!/^[0-9a-fA-F]{64}$/.test(normalized)) return false;
  const expected = signHmacSha256(secret, rawPayload);
  return crypto.timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(normalized, 'hex'));
}

export function signHmacSha256Base64(secret: string, rawPayload: string | Buffer): string {
  return crypto.createHmac('sha256', secret).update(rawPayload).digest('base64');
}

export function verifyHmacSha256Base64(
  secret: string,
  rawPayload: string | Buffer,
  providedSignatureBase64: string
): boolean {
  const trimmed = providedSignatureBase64.trim();
  if (!trimmed) return false;
  const expected = Buffer.from(signHmacSha256Base64(secret, rawPayload), 'base64');
  const provided = Buffer.from(trimmed, 'base64');
  if (expected.length === 0 || expected.length !== provided.length) return false;
  return crypto.timingSafeEqual(expected, provided);
}

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function generateTotpSecret(bytes = 20): string {
  const buf = crypto.randomBytes(bytes);
  let bits = 0;
  let value = 0;
  let output = '';
  for (const b of buf) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return output;
}

function decodeBase32(base32: string): Buffer {
  const clean = base32.toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

export function generateTotpCode(secretBase32: string, timestampMs = Date.now(), stepSec = 30): string {
  const counter = Math.floor(timestampMs / 1000 / stepSec);
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigUInt64BE(BigInt(counter), 0);
  const hmac = crypto.createHmac('sha1', decodeBase32(secretBase32)).update(counterBuf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const codeInt =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(codeInt % 1_000_000).padStart(6, '0');
}

export function verifyTotpCode(secretBase32: string, code: string, window = 1): boolean {
  const cleanCode = code.trim();
  if (!/^\d{6}$/.test(cleanCode)) return false;
  const now = Date.now();
  for (let offset = -window; offset <= window; offset++) {
    const candidate = generateTotpCode(secretBase32, now + offset * 30_000);
    if (crypto.timingSafeEqual(Buffer.from(candidate, 'utf8'), Buffer.from(cleanCode, 'utf8'))) {
      return true;
    }
  }
  return false;
}

export function buildOtpAuthUri(accountLabel: string, secret: string, issuer = 'Veltro'): string {
  return `otpauth://totp/${encodeURIComponent(`${issuer}:${accountLabel}`)}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}

export function generateOpaqueRef(prefix: string, bytes = 6): string {
  return `${prefix}-${crypto.randomBytes(bytes).toString('hex').toUpperCase()}`;
}

export function maskBankIdentifier(value: string, methodType: string): string {
  const trimmed = value.trim();
  if (methodType === 'UPI' && trimmed.includes('@')) {
    const [handle, domain] = trimmed.split('@');
    return `${handle.slice(0, Math.min(3, handle.length))}***@${domain}`;
  }
  if (trimmed.length <= 4) return '****';
  return `${'*'.repeat(Math.max(4, trimmed.length - 4))}${trimmed.slice(-4)}`;
}

export function maskPhone(phone: string): string {
  const digits = phone.replace(/\s+/g, '');
  if (digits.length <= 4) return '****';
  return `${digits.slice(0, 3)}****${digits.slice(-3)}`;
}
