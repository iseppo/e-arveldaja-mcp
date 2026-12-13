#!/usr/bin/env bash
# Simulate downloads with the verified files. Never alter the real cache.
set -euo pipefail
: "${TESSDATA_PREFIX:?Set TESSDATA_PREFIX to the verified OCR directory}"
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT

curl() {
  while [[ $# -gt 0 && $1 != -o ]]; do shift; done
  cp "$TESSDATA_PREFIX/${3##*/}" "$2"
}
export -f curl
cold=$(bash scripts/prepare-tessdata.sh "$scratch")
[[ $cold == "$(cd "$scratch" && pwd -P)" ]]

curl() { echo "Unexpected download from warm cache" >&2; return 1; }
export -f curl
warm=$(bash scripts/prepare-tessdata.sh "$scratch")
[[ $warm == "$cold" ]]
for lang in eng est; do
  file="$lang.traineddata"
  printf 'corrupt' > "$scratch/$file"
  if bash scripts/prepare-tessdata.sh "$scratch" > "$scratch/output" 2> "$scratch/error"; then
    echo "Accepted corrupt $file" >&2
    exit 1
  fi
  [[ ! -s $scratch/output ]]
  grep -F "$file: FAILED" "$scratch/error"
  cp "$TESSDATA_PREFIX/$file" "$scratch/$file"
done
