FROM oven/bun:1.4.4 AS builder

RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 curl ca-certificates build-essential && \
    rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json bun.lock ./
RUN bun install --production --frozen-lockfile

# O bundler embute NODE_ENV no binário compilado; o estágio de build
# precisa declarar production para o artefato não rodar como
# desenvolvimento em produção (chaves efêmeras e contas semeadas).
ENV NODE_ENV=production

COPY tsconfig.json build.config.json ./
COPY scripts ./scripts
COPY src ./src
COPY assets ./assets

RUN bun run build

FROM oven/bun:1.4.4 AS runtime

RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 python3-venv tesseract-ocr tesseract-ocr-por tesseract-ocr-eng tesseract-ocr-spa curl ca-certificates libstdc++6 \
    fonts-dejavu-core fonts-noto-color-emoji xz-utils && \
    rm -rf /var/lib/apt/lists/*

# O extrator de mídia precisa dos scripts de desafio e de um runtime
# JavaScript suportado para a extração completa do YouTube: sem os
# extras [default,deno] ele roda degradado e vários formatos somem.
RUN python3 -m venv /opt/orbit-python && \
    /opt/orbit-python/bin/pip install --no-cache-dir shazamio==0.9.0 \
    'yt-dlp[default,deno]==2026.12.12' gallery-dl==1.32.22 spotdl==4.6.0

WORKDIR /app

# Usuário sem privilégio: o processo decodifica mídia não confiável.
RUN groupadd --system app && useradd --system --gid app --home-dir /tmp app

COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/assets ./assets
COPY scripts ./scripts

# ffmpeg/ffprobe 9.1 pinado e conferido por checksum (o pacote da
# distribuição base é bem mais antigo); o mesmo script roda no CI.
RUN sh scripts/install-ffmpeg.sh /usr/local/bin

RUN mkdir -p models/whisper-tiny storage && \
    curl -L --fail --retry 3 --retry-delay 2 https://huggingface.co/csukuangfj/sherpa-onnx-whisper-tiny/resolve/main/tiny-encoder.int8.onnx -o models/whisper-tiny/tiny-encoder.int8.onnx && \
    curl -L --fail --retry 3 --retry-delay 2 https://huggingface.co/csukuangfj/sherpa-onnx-whisper-tiny/resolve/main/tiny-decoder.int8.onnx -o models/whisper-tiny/tiny-decoder.int8.onnx && \
    curl -L --fail --retry 3 --retry-delay 2 https://huggingface.co/csukuangfj/sherpa-onnx-whisper-tiny/resolve/main/tiny-tokens.txt -o models/whisper-tiny/tiny-tokens.txt && \
    chown -R app:app /app/storage /app/models

ENV NODE_ENV=production
ENV WHISPER_MODEL_DIR=/app/models/whisper-tiny
ENV SHAZAM_PYTHON=/opt/orbit-python/bin/python
ENV HOME=/tmp
# Os binários do venv (extrator, runtime JavaScript dele e afins)
# precisam estar no PATH para serem encontrados pelos subprocessos.
ENV PATH="/opt/orbit-python/bin:$PATH"

USER app

EXPOSE 3000

CMD ["./dist/orbit-backend"]
