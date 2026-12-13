#!/usr/bin/env bash
# Only print the directory to stdout once both models have passed verification.
set -euo pipefail
commit=e12c65a915945e4c28e237a9b52bc4a8f39a0cec
prefix=${1:-${XDG_CACHE_HOME:-$HOME/.cache}/e-arveldaja-mcp/tessdata/$commit}
mkdir -p "$prefix"
cd "$prefix"

prepare() {
  local file=$1 digest=$2 candidate=$1
  if [[ ! -f $file ]]; then
    candidate=$(mktemp "./$file.XXXXXXXX")
    temporary=$candidate
    curl -fsSL --retry 3 -o "$candidate" \
      "https://raw.githubusercontent.com/tesseract-ocr/tessdata_best/$commit/$file"
  fi
  printf '%s  %s\n' "$digest" "$candidate" | sha256sum -c - >&2
  if [[ $candidate != "$file" ]]; then
    mv "$candidate" "$file"
    temporary=
  fi
}

temporary=
trap 'if [[ -n $temporary ]]; then rm -f "$temporary"; fi' EXIT
prepare eng.traineddata 8280aed0782fe27257a68ea10fe7ef324ca0f8d85bd2fd145d1c2b560bcb66ba
prepare est.traineddata d7bfea95a53c302b378655314adc366e294a5a95d7d611911fce5e66318d3ccd
pwd -P
