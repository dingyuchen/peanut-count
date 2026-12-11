import { createHash, randomBytes, randomUUID as nodeRandomUUID } from 'node:crypto';
export const CryptoDigestAlgorithm = { SHA256: 'SHA-256' };
export const CryptoEncoding = { HEX: 'hex', BASE64: 'base64' };
export async function getRandomBytesAsync(count) { return new Uint8Array(randomBytes(count)); }
export function getRandomBytes(count) { return new Uint8Array(randomBytes(count)); }
export function randomUUID() { return nodeRandomUUID(); }
export async function digestStringAsync(algorithm, data, options = {}) {
  if (algorithm !== 'SHA-256') throw new Error(`Unsupported digest ${algorithm}`);
  return createHash('sha256').update(data, 'utf8').digest(options.encoding === 'base64' ? 'base64' : 'hex');
}
