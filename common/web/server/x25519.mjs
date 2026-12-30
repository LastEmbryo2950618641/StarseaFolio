// Minimal RFC 7748 X25519 scalar multiplication used to derive a deterministic
// public key from a 32-byte private seed. No external dependencies so the same
// module can run in Node (account gate / Electron) and in the browser (Vite).
const P = (1n << 255n) - 19n
const BASE_POINT = 9n

function loadLittleEndian(bytes) {
  let value = 0n
  for (let i = bytes.length - 1; i >= 0; i -= 1) value = (value << 8n) | BigInt(bytes[i])
  return value
}

function saveLittleEndian(value, length) {
  const out = new Uint8Array(length)
  let remaining = value
  for (let i = 0; i < length; i += 1) {
    out[i] = Number(remaining & 0xffn)
    remaining >>= 8n
  }
  return out
}

function cswap(swap, x2, x3) {
  const mask = 0n - BigInt(swap)
  return [(x2 & ~mask) | (x3 & mask), (x3 & ~mask) | (x2 & mask)]
}

/** Clamp a 32-byte private seed per RFC 7748 §5. */
export function clampPrivateSeed(seed) {
  if (!(seed instanceof Uint8Array) || seed.length !== 32) throw new Error("X25519 seed must be 32 bytes")
  const clamped = new Uint8Array(seed)
  clamped[0] &= 248
  clamped[31] = (clamped[31] & 127) | 64
  return clamped
}

/** Raw X25519 scalar multiplication (Montgomery ladder). */
export function x25519ScalarMult(scalarBytes, uBytes) {
  const k = loadLittleEndian(clampPrivateSeed(scalarBytes))
  const u = loadLittleEndian(uBytes) % P
  let x1 = u
  let x2 = 1n
  let z2 = 0n
  let x3 = u
  let z3 = 1n
  let swap = 0

  for (let t = 254; t >= 0; t -= 1) {
    const kt = Number((k >> BigInt(t)) & 1n)
    swap ^= kt
    ;[x2, x3] = cswap(swap, x2, x3)
    ;[z2, z3] = cswap(swap, z2, z3)
    swap = kt

    const a = (x2 + z2) % P
    const aa = (a * a) % P
    const b = (x2 - z2 + P) % P
    const bb = (b * b) % P
    const e = (aa - bb + P) % P
    const c = (x3 + z3) % P
    const d = (x3 - z3 + P) % P
    const da = (d * a) % P
    const cb = (c * b) % P
    x3 = ((da + cb) * (da + cb)) % P
    z3 = (x1 * ((da - cb + P) * (da - cb + P))) % P
    x2 = (aa * bb) % P
    z2 = (e * (aa + 121665n * e % P)) % P
  }
  ;[x2, x3] = cswap(swap, x2, x3)
  ;[z2, z3] = cswap(swap, z2, z3)
  const inv = modPow(z2, P - 2n)
  return saveLittleEndian((x2 * inv) % P, 32)
}

function modPow(base, exponent) {
  let result = 1n
  let b = base % P
  let e = exponent
  while (e > 0n) {
    if (e & 1n) result = (result * b) % P
    b = (b * b) % P
    e >>= 1n
  }
  return result
}

/** Derive the 32-byte X25519 public key for a 32-byte private seed. */
export function x25519PublicKeyFromSeed(seed) {
  return x25519ScalarMult(seed, saveLittleEndian(BASE_POINT, 32))
}
