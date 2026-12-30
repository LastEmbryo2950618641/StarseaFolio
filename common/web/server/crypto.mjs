import { clampPrivateSeed, x25519PublicKeyFromSeed } from "./x25519.mjs"

const PBKDF2_ITERATIONS = 310_000
const SEALED_VERSION = "v1"
const HKDF_INFO = new TextEncoder().encode("starseafolio.apikey.sealed.v1")
const WRAP_INFO = new TextEncoder().encode("starseafolio.privatekey.wrap.v1")

const enc = new TextEncoder()
const dec = new TextDecoder()

function subtle() {
  const value = globalThis.crypto?.subtle
  if (value === undefined) throw new Error("WebCrypto is unavailable")
  return value
}

function toBase64Url(bytes) {
  let binary = ""
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i])
  return btoa(binary).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "")
}

function fromBase64Url(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/u.test(value)) throw new Error("Invalid base64url value")
  const padded = value.replace(/-/gu, "+").replace(/_/gu, "/")
  const binary = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4))
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i)
  return out
}

export function generateSalt() {
  return new Uint8Array(globalThis.crypto.getRandomValues(new Uint8Array(16)))
}

export async function deriveSeedFromPassword(password, salt) {
  if (typeof password !== "string" || password.length < 6) throw new Error("密码长度不足")
  const saltBytes = typeof salt === "string" ? fromBase64Url(salt) : salt
  if (!(saltBytes instanceof Uint8Array) || saltBytes.length < 8) throw new Error("无效的密钥盐")
  const material = await subtle().importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"])
  const derived = await subtle().deriveBits({
    name: "PBKDF2",
    hash: "SHA-256",
    salt: saltBytes,
    iterations: PBKDF2_ITERATIONS,
  }, material, 256)
  return clampPrivateSeed(new Uint8Array(derived))
}

export async function deriveKeyPairFromPassword(password, salt) {
  const seed = await deriveSeedFromPassword(password, salt)
  const publicKeyRaw = x25519PublicKeyFromSeed(seed)
  const privateKeyJwk = {
    kty: "OKP",
    crv: "X25519",
    d: toBase64Url(seed),
    x: toBase64Url(publicKeyRaw),
  }
  return {
    seed,
    privateKeyJwk,
    publicKeyRaw,
    publicKeyBase64: toBase64Url(publicKeyRaw),
  }
}

export async function importPrivateKey(jwk) {
  return subtle().importKey("jwk", jwk, "X25519", false, ["deriveBits"])
}

async function importPublicKey(raw) {
  return subtle().importKey("raw", raw, "X25519", false, [])
}

async function hkdfAesKey(sharedSecret, salt, info) {
  const base = await subtle().importKey("raw", sharedSecret, "HKDF", false, ["deriveKey"])
  return subtle().deriveKey({
    name: "HKDF",
    hash: "SHA-256",
    salt,
    info,
  }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"])
}

/** Seal a UTF-8 secret to a recipient X25519 public key (raw 32 bytes or base64url). */
export async function sealSecret(plaintext, recipientPublicKey) {
  const recipientRaw = typeof recipientPublicKey === "string" ? fromBase64Url(recipientPublicKey) : recipientPublicKey
  const recipientKey = await importPublicKey(recipientRaw)
  const ephemeral = await subtle().generateKey({ name: "X25519" }, true, ["deriveBits"])
  const ephemeralRaw = new Uint8Array(await subtle().exportKey("raw", ephemeral.publicKey))
  const shared = await subtle().deriveBits({ name: "X25519", public: recipientKey }, ephemeral.privateKey, 256)
  const aes = await hkdfAesKey(shared, ephemeralRaw, HKDF_INFO)
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12))
  const ciphertext = await subtle().encrypt({ name: "AES-GCM", iv }, aes, enc.encode(plaintext))
  return [SEALED_VERSION, toBase64Url(ephemeralRaw), toBase64Url(iv), toBase64Url(new Uint8Array(ciphertext))].join(".")
}

/** Open a sealed secret using the recipient's private key JWK. */
export async function openSecret(sealed, privateKeyJwk) {
  const parts = typeof sealed === "string" ? sealed.split(".") : []
  if (parts.length !== 4 || parts[0] !== SEALED_VERSION) throw new Error("密文格式无效")
  const ephemeralRaw = fromBase64Url(parts[1])
  const iv = fromBase64Url(parts[2])
  const ciphertext = fromBase64Url(parts[3])
  if (ephemeralRaw.length !== 32 || iv.length !== 12) throw new Error("密文参数无效")
  const privateKey = await importPrivateKey(privateKeyJwk)
  const ephemeralKey = await importPublicKey(ephemeralRaw)
  const shared = await subtle().deriveBits({ name: "X25519", public: ephemeralKey }, privateKey, 256)
  const aes = await hkdfAesKey(shared, ephemeralRaw, HKDF_INFO)
  const plaintext = await subtle().decrypt({ name: "AES-GCM", iv }, aes, ciphertext)
  return dec.decode(plaintext)
}

/** Server-side master key derived from an environment secret; never persisted. */
export async function deriveMasterKey(secret) {
  if (typeof secret !== "string" || secret.length < 16) throw new Error("ACCOUNT_GATE_MASTER_KEY 至少需要 16 位")
  const material = await subtle().importKey("raw", enc.encode(secret), "HKDF", false, ["deriveKey"])
  return subtle().deriveKey({
    name: "HKDF",
    hash: "SHA-256",
    salt: enc.encode("starseafolio.account-gate.master"),
    info: WRAP_INFO,
  }, material, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"])
}

export async function wrapPrivateSeed(seed, masterKey) {
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12))
  const ciphertext = await subtle().encrypt({ name: "AES-GCM", iv }, masterKey, seed)
  return [SEALED_VERSION, toBase64Url(iv), toBase64Url(new Uint8Array(ciphertext))].join(".")
}

export async function unwrapPrivateSeed(wrapped, masterKey) {
  const parts = typeof wrapped === "string" ? wrapped.split(".") : []
  if (parts.length !== 3 || parts[0] !== SEALED_VERSION) throw new Error("私钥封装格式无效")
  const iv = fromBase64Url(parts[1])
  const ciphertext = fromBase64Url(parts[2])
  const seed = new Uint8Array(await subtle().decrypt({ name: "AES-GCM", iv }, masterKey, ciphertext))
  return clampPrivateSeed(seed)
}

export function privateKeyJwkFromSeed(seed) {
  const clamped = clampPrivateSeed(seed)
  const publicKeyRaw = x25519PublicKeyFromSeed(clamped)
  return {
    kty: "OKP",
    crv: "X25519",
    d: toBase64Url(clamped),
    x: toBase64Url(publicKeyRaw),
  }
}
