// Defaults balance responsiveness with external provider variability.
// All values remain configurable via env vars for production tuning.
const DEFAULT_PROVIDER_TIMEOUT_MS = 10_000;
const DEFAULT_TRANSCRIPTION_TIMEOUT_MS = 60_000;
const DEFAULT_TRANSCRIPTION_PROCESS_TIMEOUT_MS = 45_000;
const DEFAULT_IMAGE_GENERATION_TIMEOUT_MS = 90_000;
const DEFAULT_IMAGE_GENERATION_MIN_INTERVAL_MS = 45_000;
const DEFAULT_MEDIA_FETCH_TIMEOUT_MS = 10_000;
// Fontes de mídia alternativas e lentas (ex.: mídia do TikTok) respondem
// acima dos 10s do limite padrão; o limite maior evita descartar respostas
// válidas que só chegam depois.
const DEFAULT_SLOW_MEDIA_FETCH_TIMEOUT_MS = 30_000;
const DEFAULT_LOCAL_PROCESS_TIMEOUT_MS = 20_000;
// OCR com três idiomas em instância pequena passa dos 20s genéricos
// mesmo com imagem comum; prazo próprio, ainda síncrono e honesto.
const DEFAULT_OCR_TIMEOUT_MS = 30_000;
const DEFAULT_EXTRACTOR_TIMEOUT_MS = 30_000;
const DEFAULT_SPOTDL_TIMEOUT_MS = 300_000;

function readTimeout(name: string, fallback: number, minimum: number = 100): number {
  const raw = process.env[name];

  if (!raw) return fallback;

  const value = Number(raw);

  if (!Number.isFinite(value) || value < minimum) return fallback;

  return Math.floor(value);
}

/**
 * Provedores externos (downloads, busca, IA) variam muito de latência e podem
 * levar vários segundos em instâncias pequenas. O limite é configurável para
 * permitir valores menores em testes e maiores em produção.
 */
export function providerTimeoutMs(): number {
  return readTimeout('PROVIDER_TIMEOUT_MS', DEFAULT_PROVIDER_TIMEOUT_MS, 50);
}

export function transcriptionTimeoutMs(): number {
  return readTimeout('TRANSCRIPTION_TIMEOUT_MS', DEFAULT_TRANSCRIPTION_TIMEOUT_MS, 1_000);
}

export function transcriptionProcessTimeoutMs(): number {
  return readTimeout('TRANSCRIPTION_PROCESS_TIMEOUT_MS', DEFAULT_TRANSCRIPTION_PROCESS_TIMEOUT_MS, 1_000);
}

/**
 * Geração de imagem síncrona: o serviço gratuito pode levar dezenas de
 * segundos e limita a 1 imagem a cada 45s por IP de saída (valor informado
 * pelo próprio serviço). O intervalo mínimo entre gerações é configurável
 * para testes e ajuste de produção.
 */
export function imageGenerationTimeoutMs(): number {
  return readTimeout('IMAGE_GEN_TIMEOUT_MS', DEFAULT_IMAGE_GENERATION_TIMEOUT_MS, 1_000);
}

export function imageGenerationMinIntervalMs(): number {
  return readTimeout('IMAGE_GEN_MIN_INTERVAL_MS', DEFAULT_IMAGE_GENERATION_MIN_INTERVAL_MS, 0);
}

export function mediaFetchTimeoutMs(): number {
  return readTimeout('MEDIA_FETCH_TIMEOUT_MS', DEFAULT_MEDIA_FETCH_TIMEOUT_MS, 500);
}

export function slowMediaFetchTimeoutMs(): number {
  return readTimeout('SLOW_MEDIA_FETCH_TIMEOUT_MS', DEFAULT_SLOW_MEDIA_FETCH_TIMEOUT_MS, 1_000);
}

export function localProcessTimeoutMs(): number {
  return readTimeout('LOCAL_PROCESS_TIMEOUT_MS', DEFAULT_LOCAL_PROCESS_TIMEOUT_MS, 1_000);
}

export function ocrTimeoutMs(): number {
  return readTimeout('OCR_TIMEOUT_MS', DEFAULT_OCR_TIMEOUT_MS, 1_000);
}

export function extractorTimeoutMs(): number {
  return readTimeout('EXTRACTOR_TIMEOUT_MS', DEFAULT_EXTRACTOR_TIMEOUT_MS, 1_000);
}

export function spotdlTimeoutMs(): number {
  return readTimeout('SPOTDL_TIMEOUT_MS', DEFAULT_SPOTDL_TIMEOUT_MS, 10_000);
}
