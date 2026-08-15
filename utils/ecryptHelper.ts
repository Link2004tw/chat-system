import crypto from "crypto";

const ALGORITHM = "aes-256-gcm";
const KEY = Buffer.from(process.env.MESSAGE_ENCRYPTION_KEY!, "base64");

if (KEY.length !== 32) {
  throw new Error("MESSAGE_ENCRYPTION_KEY must be 32 bytes (base64)");
}

export interface EncryptedPayload {
  content: string; // base64
  iv: string; // base64
  authTag: string; // base64
}

/**
 * Encrypt plaintext message
 */
export function encryptMessage(plaintext: string): EncryptedPayload {
  const iv = crypto.randomBytes(12); // 96-bit IV (recommended for GCM)

  const cipher = crypto.createCipheriv(ALGORITHM, KEY, iv);

  const encrypted = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);

  const authTag = cipher.getAuthTag();

  return {
    content: encrypted.toString("base64"),
    iv: iv.toString("base64"),
    authTag: authTag.toString("base64"),
  };
}

/**
 * Decrypt encrypted message
 */
export function decryptMessage(payload: EncryptedPayload): string {
  const decipher = crypto.createDecipheriv(
    ALGORITHM,
    KEY,
    Buffer.from(payload.iv, "base64"),
  );

  decipher.setAuthTag(Buffer.from(payload.authTag, "base64"));

  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(payload.content, "base64")),
    decipher.final(),
  ]);

  return decrypted.toString("utf8");
}
