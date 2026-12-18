#!/bin/sh
# Instala o ffmpeg/ffprobe 9.1 (build estático linkado na página
# oficial de download do projeto) no diretório informado.
# O pacote da distribuição base ficou para trás (7.1.x), então a
# imagem e o CI usam este mesmo build, pinado por data e conferido
# por SHA-256 antes de extrair. Builds de fim de mês são mantidos
# por dois anos na origem; ao atualizar, troque tag, versão do
# arquivo e os dois checksums juntos.
set -eu

DEST="${1:-/usr/local/bin}"
TAG="autobuild-2026-11-30-12-45"
BUILD="n9.1-7-gb19b76de55"

case "$(uname -m)" in
  x86_64)
    ARCH="linux64"
    SHA256="1baa4ab43583a6c9882e7c7e61ed3bf16f8f09254c9a4265d616c30fe1fdf173"
    ;;
  aarch64|arm64)
    ARCH="linuxarm64"
    SHA256="4d1269102e02fc809d6564c8c914b955e8210c7cda4a0ae6abaa8601a6388c0f"
    ;;
  *)
    echo "Arquitetura sem build de ffmpeg pinado: $(uname -m)" >&2
    exit 1
    ;;
esac

FILE="ffmpeg-${BUILD}-${ARCH}-gpl-9.1.tar.xz"
URL="https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/${TAG}/${FILE}"

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

curl -fsSL --retry 5 --retry-delay 3 --retry-all-errors --connect-timeout 15 -o "$TMP/$FILE" "$URL"
echo "$SHA256  $TMP/$FILE" | sha256sum -c - >/dev/null
tar --no-same-owner -xJf "$TMP/$FILE" -C "$TMP" --strip-components=1 --wildcards '*/bin/ffmpeg' '*/bin/ffprobe'

mkdir -p "$DEST"
install -m 0755 "$TMP/bin/ffmpeg" "$DEST/ffmpeg"
install -m 0755 "$TMP/bin/ffprobe" "$DEST/ffprobe"

"$DEST/ffmpeg" -hide_banner -version | head -n 1
"$DEST/ffprobe" -hide_banner -version | head -n 1
