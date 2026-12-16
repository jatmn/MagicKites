import { chmodSync, existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export type NativeToolName = "shellcheck" | "actionlint" | "hadolint";
export type PlatformKey =
  "linux-x64" | "linux-arm64" | "darwin-x64" | "darwin-arm64";

export interface NativeToolAsset {
  readonly url: string;
  readonly sha256: string;
  readonly archive: "tar.gz" | "raw";
  readonly binaryInArchive?: string;
}

export interface NativeToolSpec {
  readonly version: string;
  readonly assets: Readonly<Record<PlatformKey, NativeToolAsset>>;
}

export const TOOL_MANIFEST: Readonly<Record<NativeToolName, NativeToolSpec>> = {
  shellcheck: {
    version: "v0.12.0",
    assets: {
      "linux-x64": {
        url: "https://github.com/koalaman/shellcheck/releases/download/v0.12.0/shellcheck-v0.12.0.linux.x86_64.tar.gz",
        sha256:
          "11b3672390576d2dc9d7172d52d51a90f917100b07e0f840a1a96bcc6bc9294e",
        archive: "tar.gz",
        binaryInArchive: "shellcheck-v0.12.0/shellcheck",
      },
      "linux-arm64": {
        url: "https://github.com/koalaman/shellcheck/releases/download/v0.12.0/shellcheck-v0.12.0.linux.aarch64.tar.gz",
        sha256:
          "67c620344c90f87fe229844d537bc45499c9e6bb93efeb136d0ccf05b6f51aed",
        archive: "tar.gz",
        binaryInArchive: "shellcheck-v0.12.0/shellcheck",
      },
      "darwin-x64": {
        url: "https://github.com/koalaman/shellcheck/releases/download/v0.12.0/shellcheck-v0.12.0.darwin.x86_64.tar.gz",
        sha256:
          "5d7d970bb3b1f4bbc085bb832931732628969873df9e13678cd0204ab540fc65",
        archive: "tar.gz",
        binaryInArchive: "shellcheck-v0.12.0/shellcheck",
      },
      "darwin-arm64": {
        url: "https://github.com/koalaman/shellcheck/releases/download/v0.12.0/shellcheck-v0.12.0.darwin.aarch64.tar.gz",
        sha256:
          "c014f7e5f766d68c9ce6f2cd322f8c2b7e531dc7ad7f008b30ec76b6d606a307",
        archive: "tar.gz",
        binaryInArchive: "shellcheck-v0.12.0/shellcheck",
      },
    },
  },
  actionlint: {
    version: "v1.7.12",
    assets: {
      "linux-x64": {
        url: "https://github.com/rhysd/actionlint/releases/download/v1.7.12/actionlint_1.7.12_linux_amd64.tar.gz",
        sha256:
          "8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8",
        archive: "tar.gz",
        binaryInArchive: "actionlint",
      },
      "linux-arm64": {
        url: "https://github.com/rhysd/actionlint/releases/download/v1.7.12/actionlint_1.7.12_linux_arm64.tar.gz",
        sha256:
          "325e971b6ba9bfa504672e29be93c24981eeb1c07576d730e9f7c8805afff0c6",
        archive: "tar.gz",
        binaryInArchive: "actionlint",
      },
      "darwin-x64": {
        url: "https://github.com/rhysd/actionlint/releases/download/v1.7.12/actionlint_1.7.12_darwin_amd64.tar.gz",
        sha256:
          "5b44c3bc2255115c9b69e30efc0fecdf498fdb63c5d58e17084fd5f16324c644",
        archive: "tar.gz",
        binaryInArchive: "actionlint",
      },
      "darwin-arm64": {
        url: "https://github.com/rhysd/actionlint/releases/download/v1.7.12/actionlint_1.7.12_darwin_arm64.tar.gz",
        sha256:
          "aba9ced2dee8d27fecca3dc7feb1a7f9a52caefa1eb46f3271ea66b6e0e6953f",
        archive: "tar.gz",
        binaryInArchive: "actionlint",
      },
    },
  },
  hadolint: {
    version: "v2.16.1",
    assets: {
      "linux-x64": {
        url: "https://github.com/hadolint/hadolint/releases/download/v2.16.1/hadolint-linux-x86_64",
        sha256:
          "a61d39d96e6567f80066a978f37374116392ebae7024f1e09130eb1c96402244",
        archive: "raw",
      },
      "linux-arm64": {
        url: "https://github.com/hadolint/hadolint/releases/download/v2.16.1/hadolint-linux-arm64",
        sha256:
          "1456de767eff1cdd566a4a2f73d600f98d9f7af7e010212de98b40a02e02802e",
        archive: "raw",
      },
      "darwin-x64": {
        url: "https://github.com/hadolint/hadolint/releases/download/v2.16.1/hadolint-macos-x86_64",
        sha256:
          "a92fe0bfefe1d4aa5082c54ad051f1e9c8b5b21f0a9cfa475867ee1cd5882672",
        archive: "raw",
      },
      "darwin-arm64": {
        url: "https://github.com/hadolint/hadolint/releases/download/v2.16.1/hadolint-macos-arm64",
        sha256:
          "9c04539bd0eb6306b07bb42431013ddc2099f3d3e2363449df11709008d61712",
        archive: "raw",
      },
    },
  },
};

export function resolvePlatformKey(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): PlatformKey {
  const key = `${platform}-${arch}`;
  if (
    key === "linux-x64" ||
    key === "linux-arm64" ||
    key === "darwin-x64" ||
    key === "darwin-arm64"
  ) {
    return key;
  }
  throw new Error(`Unsupported platform for native lint tools: ${key}`);
}

export function sha256Hex(bytes: Uint8Array): string {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(bytes);
  return hasher.digest("hex");
}

export function defaultToolsCacheDir(repoRoot: string): string {
  const override = process.env.LINT_TOOLS_CACHE_DIR?.trim();
  return override
    ? resolve(override)
    : resolve(repoRoot, "node_modules/.cache/lint-tools");
}

export async function ensureNativeTool(
  name: NativeToolName,
  options: {
    repoRoot: string;
    cacheDir?: string;
    platformKey?: PlatformKey;
    fetchImpl?: typeof fetch;
  },
): Promise<string> {
  const spec = TOOL_MANIFEST[name];
  const platformKey = options.platformKey ?? resolvePlatformKey();
  const asset = spec.assets[platformKey];
  const cacheDir = options.cacheDir ?? defaultToolsCacheDir(options.repoRoot);
  const toolDir = join(cacheDir, `${name}-${spec.version}-${platformKey}`);
  const binaryPath = join(toolDir, name);
  const stampPath = join(toolDir, ".sha256");

  if (existsSync(binaryPath) && existsSync(stampPath)) {
    const cachedStamp = (await Bun.file(stampPath).text()).trim();
    if (cachedStamp === asset.sha256) {
      return binaryPath;
    }
  }

  mkdirSync(toolDir, { recursive: true });
  const doFetch = options.fetchImpl ?? fetch;
  const response = await doFetch(asset.url);
  if (!response.ok) {
    throw new Error(
      `Failed to download ${name} ${spec.version} from ${asset.url}: HTTP ${response.status}`,
    );
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  const actualSha = sha256Hex(bytes);
  if (actualSha !== asset.sha256) {
    throw new Error(
      `SHA256 mismatch for ${name} ${spec.version} (${platformKey}): expected ${asset.sha256}, got ${actualSha}`,
    );
  }

  const stageDir = join(toolDir, `.stage-${process.pid}-${Date.now()}`);
  mkdirSync(stageDir, { recursive: true });
  try {
    const stagedBinary = join(stageDir, name);
    if (asset.archive === "raw") {
      await Bun.write(stagedBinary, bytes);
    } else {
      const archivePath = join(stageDir, "archive.tar.gz");
      await Bun.write(archivePath, bytes);
      const extractDir = join(stageDir, "extract");
      mkdirSync(extractDir, { recursive: true });
      const tar = Bun.spawnSync(
        ["tar", "-xzf", archivePath, "-C", extractDir],
        {
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      if (tar.exitCode !== 0) {
        throw new Error(
          `Failed to extract ${name} archive: ${tar.stderr.toString().trim()}`,
        );
      }
      const member = asset.binaryInArchive ?? name;
      const extractedPath = join(extractDir, member);
      if (!existsSync(extractedPath)) {
        throw new Error(
          `Extracted ${name} archive missing expected binary ${member}`,
        );
      }
      renameSync(extractedPath, stagedBinary);
    }
    chmodSync(stagedBinary, 0o755);
    mkdirSync(dirname(binaryPath), { recursive: true });
    renameSync(stagedBinary, binaryPath);
    await Bun.write(stampPath, `${asset.sha256}\n`);
    return binaryPath;
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}
