/**
 * Pure Web Crypto API helpers for Cloudflare Workers:
 *   - PBKDF2-SHA256 password hashing (timing-safe comparison)
 *   - SHA-256 hex token hashing
 *   - AES-256-GCM encryption for per-tenant Bluesky App Passwords
 *   - PKCE S256 verification (OAuth 2.1)
 */

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function toHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function fromHex(hex: string): Uint8Array {
  const clean = hex.replace(/[^0-9a-f]/gi, "");
  const out = new Uint8Array(Math.floor(clean.length / 2));
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", textEncoder.encode(value));
  return toHex(new Uint8Array(digest));
}

export async function verifyPkceS256(verifier: string, expectedChallenge: string): Promise<boolean> {
  const digest = await crypto.subtle.digest("SHA-256", textEncoder.encode(verifier));
  const actual = base64UrlEncode(new Uint8Array(digest));
  return constantTimeEqual(actual, expectedChallenge);
}

export function generateOpaqueToken(prefix = "ff_tok_"): string {
  const random = new Uint8Array(24);
  crypto.getRandomValues(random);
  return `${prefix}${base64UrlEncode(random)}`;
}

export async function hashPasswordPBKDF2(password: string): Promise<string> {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    textEncoder.encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const derived = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations: 100_000, hash: "SHA-256" },
    keyMaterial,
    256,
  );
  return `pbkdf2_sha256:100000:${toHex(salt)}:${toHex(new Uint8Array(derived))}`;
}

export async function verifyPasswordPBKDF2(password: string, stored: string): Promise<boolean> {
  const parts = stored.split(":");
  if (parts.length !== 4 || parts[0] !== "pbkdf2_sha256") return false;
  const iterations = Math.min(200_000, parseInt(parts[1], 10) || 100_000);
  const salt = fromHex(parts[2]);
  const expectedHex = parts[3];
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    textEncoder.encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const derived = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt: salt.buffer as ArrayBuffer, iterations, hash: "SHA-256" },
    keyMaterial,
    256,
  );
  return constantTimeEqual(toHex(new Uint8Array(derived)), expectedHex);
}

async function deriveAesKey(secretSeed: string): Promise<CryptoKey> {
  const material = await crypto.subtle.digest("SHA-256", textEncoder.encode(secretSeed));
  return crypto.subtle.importKey("raw", material, { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
}

export async function encryptSecret(plaintext: string, secretSeed: string): Promise<string> {
  const key = await deriveAesKey(secretSeed);
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const cipher = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    textEncoder.encode(plaintext),
  );
  return `gcm1:${base64UrlEncode(iv)}:${base64UrlEncode(new Uint8Array(cipher))}`;
}

export async function decryptSecret(encoded: string, secretSeed: string): Promise<string> {
  if (!encoded.startsWith("gcm1:")) return encoded;
  const parts = encoded.split(":");
  if (parts.length !== 3) throw new Error("Invalid encrypted payload");
  const decodeB64Url = (s: string) => {
    const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4);
    const bin = atob(b64);
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return arr;
  };
  const iv = decodeB64Url(parts[1]);
  const cipher = decodeB64Url(parts[2]);
  const key = await deriveAesKey(secretSeed);
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: iv.buffer as ArrayBuffer },
    key,
    cipher.buffer as ArrayBuffer,
  );
  return textDecoder.decode(plain);
}
