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
    if (key.byteLength !== 32 || key.toString("base64url") !== secretsKey)
      throw new Error("Invalid SECRETS_KEY");
    this.#key = crypto.subtle.importKey("raw", key, "AES-GCM", false, [
      "encrypt",
      "decrypt",
    ]);
  }

  seal(poolId: string, secret: string) {
    return this.#seal(`pool-agent-token:${poolId}`, secret);
  }

  open(poolId: string, sealed: Uint8Array) {
    return this.#open(`pool-agent-token:${poolId}`, sealed);
  }

  sealGitHubApp(config: string) {
    return this.#seal("github-app-config", config);
  }

  openGitHubApp(sealed: Uint8Array) {
    return this.#open("github-app-config", sealed);
  }

  async #seal(context: string, secret: string): Promise<Uint8Array> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const sealed = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: text.encode(context) },
      await this.#key,
      text.encode(secret),
    );
    return Buffer.concat([iv, new Uint8Array(sealed)]);
  }

  async #open(context: string, sealed: Uint8Array): Promise<string> {
    const opened = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: sealed.slice(0, 12),
        additionalData: text.encode(context),
      },
      await this.#key,
      sealed.slice(12),
    );
    return new TextDecoder().decode(opened);
  }

  /** Seal a sidecar container's environment map with AES-256-GCM bound to pool ID + container name. */
  async sealContainerEnv(
    poolId: string,
    containerName: string,
    env: Readonly<Record<string, string>>,
  ): Promise<string> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const sealed = await crypto.subtle.encrypt(
      {
        name: "AES-GCM",
        iv,
        additionalData: text.encode(
          `pool-container-env:${poolId}:${containerName}`,
        ),
      },
      await this.#key,
      text.encode(JSON.stringify(env)),
    );
    return `v1:${Buffer.concat([iv, new Uint8Array(sealed)]).toString("base64url")}`;
  }

  /** Unseal a sidecar container's environment map sealed by `sealContainerEnv`. */
  async openContainerEnv(
    poolId: string,
    containerName: string,
    sealed: string,
  ): Promise<Record<string, string>> {
    if (!sealed.startsWith("v1:"))
      throw new Error("Unsupported sealed container environment format");
    const raw = Buffer.from(sealed.slice(3), "base64url");
    if (raw.byteLength < 13)
      throw new Error("Truncated sealed container environment");
    const opened = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: raw.subarray(0, 12),
        additionalData: text.encode(
          `pool-container-env:${poolId}:${containerName}`,
        ),
      },
      await this.#key,
      raw.subarray(12),
    );
    const parsed: unknown = JSON.parse(new TextDecoder().decode(opened));
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      throw new Error("Invalid decrypted container environment");
    }
    const result: Record<string, string> = {};
    for (const [key, value] of Object.entries(
      parsed as Record<string, unknown>,
    )) {
      if (typeof value !== "string")
        throw new Error("Invalid decrypted container environment value");
      result[key] = value;
    }
    return result;
  }

  /** Seal a pool's remote builder credentials with AES-256-GCM bound to the pool ID. */
  async sealRemoteBuilderCredentials(
    poolId: string,
    credentials: Readonly<Record<string, string>>,
  ): Promise<string> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const sealed = await crypto.subtle.encrypt(
      {
        name: "AES-GCM",
        iv,
        additionalData: text.encode(`pool-remote-builder:${poolId}`),
      },
      await this.#key,
      text.encode(JSON.stringify(credentials)),
    );
    return `v1:${Buffer.concat([iv, new Uint8Array(sealed)]).toString("base64url")}`;
  }

  /** Unseal a pool's remote builder credentials sealed by `sealRemoteBuilderCredentials`. */
  async openRemoteBuilderCredentials(
    poolId: string,
    sealed: string,
  ): Promise<Record<string, string>> {
    if (!sealed.startsWith("v1:"))
      throw new Error("Unsupported sealed remote builder credentials format");
    const raw = Buffer.from(sealed.slice(3), "base64url");
    if (raw.byteLength < 13)
      throw new Error("Truncated sealed remote builder credentials");
    const opened = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: raw.subarray(0, 12),
        additionalData: text.encode(`pool-remote-builder:${poolId}`),
      },
      await this.#key,
      raw.subarray(12),
    );
    const parsed: unknown = JSON.parse(new TextDecoder().decode(opened));
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      throw new Error("Invalid decrypted remote builder credentials");
    }
    const result: Record<string, string> = {};
    for (const [key, value] of Object.entries(
      parsed as Record<string, unknown>,
    )) {
      if (typeof value !== "string")
        throw new Error("Invalid decrypted remote builder credential value");
      result[key] = value;
    }
    return result;
  }
}
