#!/bin/sh
set -eu

# Buildkite can ask OpenSSH to accept new keys. Require an exact GitHub pin
# before OpenSSH applies that policy.
case "$1" in
    ORDER) exit 0 ;;
    HOSTNAME|ADDRESS)
        exec /usr/bin/grep -Fxq -- "github.com $2 $3" /etc/ssh/magickites_github_known_hosts
        ;;
    *) exit 1 ;;
esac
