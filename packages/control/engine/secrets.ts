import { Buffer } from "node:buffer";

const text = new TextEncoder();

/**
 * Seals pool agent tokens with SECRETS_KEY (AES-256-GCM). The pool ID is
 * authenticated with each token, so a sealed value can't be moved to
 * another pool's row.
 */
export class SecretBox {
  readonly #key: Promise<CryptoKey>;

  constructor(secretsKey: string) {
    const key = Buffer.from(secretsKey, "base64url");
    if (key.byteLength !== 32 || key.toString("base64url") !== secretsKey) throw new Error("Invalid SECRETS_KEY");
    this.#key = crypto.subtle.importKey("raw", key, "AES-GCM", false, ["encrypt", "decrypt"]);
  }

  async seal(poolId: string, secret: string): Promise<Uint8Array> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const sealed = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: text.encode(`pool-agent-token:${poolId}`) },
      await this.#key,
      text.encode(secret),
    );
    return Buffer.concat([iv, new Uint8Array(sealed)]);
  }

  async open(poolId: string, sealed: Uint8Array): Promise<string> {
    const opened = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: sealed.slice(0, 12), additionalData: text.encode(`pool-agent-token:${poolId}`) },
      await this.#key,
      sealed.slice(12),
    );
    return new TextDecoder().decode(opened);
  }
}
