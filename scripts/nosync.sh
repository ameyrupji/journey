#!/usr/bin/env bash
# Stops the heavy generated folders from being synced by iCloud (or other File Provider sync).
# iCloud skips any file or folder whose name ends in ".nosync", so each node_modules is renamed to
# node_modules.nosync and replaced by a symlink. Safe to re-run. Stop dev servers (vite) first.
set -euo pipefail
cd "$(dirname "$0")/.."
find . -name node_modules -type d -prune -not -path '*/node_modules/*' -not -path './.git/*' | while read -r d; do
  [ -L "$d" ] && continue
  echo "nosync: $d"
  mv "$d" "$d.nosync" && ln -s "$(basename "$d").nosync" "$d"
done
cat <<MSG

Terraform keeps ~hundreds of MB of provider binaries in .terraform/ inside the project. Keep that out of the
synced folder by adding this to your shell profile (then run 'terraform init' once per root):

  export TF_DATA_DIR="\$HOME/.cache/journey-aws/terraform/\$(basename "\$PWD")"

Go's build and module caches already live in ~/Library/Caches and ~/go, outside the project.
MSG
