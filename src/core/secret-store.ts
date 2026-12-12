export const ENCRYPTED_SECRET_PREFIX = 'enc:v1:';

/**
 * Structural subset of Electron's `safeStorage` API. Keeping the interface
 * local avoids importing `electron` from core modules (and from unit tests).
 */
export interface SecretCipher {
  isEncryptionAvailable(): boolean;
  encryptString(plain: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

export function isEncryptedSecret(value?: string): boolean {
  return typeof value === 'string' && value.startsWith(ENCRYPTED_SECRET_PREFIX);
}

export function encryptSecret(
  plain: string,
  cipher?: SecretCipher | null,
): { value: string; encrypted: boolean } {
  if (!plain) {
    return { value: plain, encrypted: false };
  }
  if (isEncryptedSecret(plain)) {
    return { value: plain, encrypted: true };
  }
  try {
    if (!cipher || !cipher.isEncryptionAvailable()) {
      return { value: plain, encrypted: false };
    }
    const encrypted = cipher.encryptString(plain);
    if (!Buffer.isBuffer(encrypted) || encrypted.length === 0) {
      return { value: plain, encrypted: false };
    }
    return {
      value: `${ENCRYPTED_SECRET_PREFIX}${encrypted.toString('base64')}`,
      encrypted: true,
    };
  } catch {
    return { value: plain, encrypted: false };
  }
}

export function decryptSecret(
  stored: string,
  cipher?: SecretCipher | null,
): { value: string; wasEncrypted: boolean; failed?: boolean } {
  if (!isEncryptedSecret(stored)) {
    return { value: typeof stored === 'string' ? stored : '', wasEncrypted: false };
  }

  const failed = { value: '', wasEncrypted: true, failed: true };
  const payload = stored.slice(ENCRYPTED_SECRET_PREFIX.length);
  if (payload.length === 0 || !/^[A-Za-z0-9+\/]+={0,2}$/.test(payload)) return failed;

  try {
    if (!cipher || !cipher.isEncryptionAvailable()) return failed;
    const value = cipher.decryptString(Buffer.from(payload, 'base64'));
    return { value, wasEncrypted: true };
  } catch {
    return failed;
  }
}
