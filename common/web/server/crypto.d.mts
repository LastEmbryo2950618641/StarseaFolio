export type PrivateKeyJwk = Readonly<{ kty: "OKP", crv: "X25519", d: string, x: string }>

export function generateSalt(): Uint8Array
export function deriveSeedFromPassword(password: string, salt: string | Uint8Array): Promise<Uint8Array>
export function deriveKeyPairFromPassword(password: string, salt: string | Uint8Array): Promise<Readonly<{
  seed: Uint8Array
  privateKeyJwk: PrivateKeyJwk
  publicKeyRaw: Uint8Array
  publicKeyBase64: string
}>>
export function importPrivateKey(jwk: PrivateKeyJwk): Promise<CryptoKey>
export function sealSecret(plaintext: string, recipientPublicKey: string | Uint8Array): Promise<string>
export function openSecret(sealed: string, privateKeyJwk: PrivateKeyJwk): Promise<string>
export function deriveMasterKey(secret: string): Promise<CryptoKey>
export function wrapPrivateSeed(seed: Uint8Array, masterKey: CryptoKey): Promise<string>
export function unwrapPrivateSeed(wrapped: string, masterKey: CryptoKey): Promise<Uint8Array>
export function privateKeyJwkFromSeed(seed: Uint8Array): PrivateKeyJwk
