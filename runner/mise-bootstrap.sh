#!/usr/bin/env bash
# Installed as /usr/local/bin/mise, with node, npm, pnpm, bun, go and friends linked
# to it. The first call downloads the pinned, checksum-verified mise release into
# the runner user's data directory, so the image does not carry the 200 MiB
# binary. Every call then runs the real mise under the name it was called by, so
# `node` resolves through mise and installs Node on first use.
set -euo pipefail

# shellcheck source=runner/versions.env
. /etc/buildkite-agent/versions.env

data_dir=${MISE_DATA_DIR:-${HOME:-/home/buildkite-agent}/.local/share/mise}
mise_bin="$data_dir/bin/mise-$MISE_VERSION"

if [[ ! -x "$mise_bin" ]]; then
    mkdir -p -- "$data_dir/bin"
    tmp=$(mktemp -d "$data_dir/bin/.mise-download.XXXXXX")
    trap 'rm -rf -- "$tmp"' EXIT
    archive="mise-v${MISE_VERSION}-linux-x64.tar.xz"
    curl -fsSL --retry 3 \
        "https://github.com/jdx/mise/releases/download/v${MISE_VERSION}/${archive}" \
        -o "$tmp/$archive"
    printf '%s  %s\n' "$MISE_SHA256" "$tmp/$archive" | sha256sum -c --quiet -
    tar -xJf "$tmp/$archive" -C "$tmp" mise/bin/mise
    chmod 0755 "$tmp/mise/bin/mise"
    mv -f -- "$tmp/mise/bin/mise" "$mise_bin"
    rm -rf -- "$tmp"
    trap - EXIT
fi

# mise picks its shim mode from the name it is run under, so run it through a link
# named after the command that was called.
name=${0##*/}
link="$data_dir/bin/$MISE_VERSION/$name"
if [[ "$(readlink -- "$link" 2> /dev/null)" != "$mise_bin" ]]; then
    mkdir -p -- "${link%/*}"
    ln -sfn -- "$mise_bin" "$link"
fi
exec "$link" "$@"
