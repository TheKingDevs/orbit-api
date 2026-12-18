/**
 * Trabalhos (Jobs): tipos e regras puras do playground.
 *
 * Um único endereço cria, lista, consulta e cancela trabalhos.
 * Só criar consome cota; consultar, listar e cancelar não consomem.
 * O estado mostrado é sempre o estado real devolvido pelo servidor:
 * nada de porcentagem ou tempo estimado inventados aqui.
 */

export type JobStatus =
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "expired";

export interface JobView {
  id: string;
  type: string;
  status: JobStatus;
  queuePosition: number | null;
  queuedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  result?: unknown;
  error?: { message?: string; status?: number };
}

export function isTerminalJobStatus(status: string): boolean {
  return (
    status === "succeeded" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "expired"
  );
}

export function jobStatusLabel(status: string): string {
  switch (status) {
    case "queued":
      return "Na fila";
    case "running":
      return "Em execução";
    case "succeeded":
      return "Concluído";
    case "failed":
      return "Falhou";
    case "cancelled":
      return "Cancelado";
    case "expired":
      return "Expirado";
    default:
      return status;
  }
}

export function jobTypeLabel(type: string): string {
  switch (type) {
    case "image-generation":
    case "image":
      return "Imagem";
    case "download":
      return "Download";
    case "transcription":
      return "Transcrição";
    case "audio-summary":
      return "Resumo de áudio";
    default:
      return type;
  }
}

/**
 * Ritmo de consulta do estado real: 2s no começo, quando o trabalho
 * costuma terminar, e 5s depois de 30s, para não martelar o servidor
 * em trabalho longo. A consulta não consome cota.
 */
export function jobPollDelayMs(elapsedMs: number): number {
  return elapsedMs < 30_000 ? 2_000 : 5_000;
}

export type JobPlatformInput = "url" | "name" | "url-or-name";

export interface JobPlatformVariant {
  /** Código enviado ao servidor para este tipo. */
  value: string;
  label: string;
}

export interface JobPlatform {
  value: string;
  label: string;
  input: JobPlatformInput;
  mediaTypes?: string[];
  mediaTypeDefault?: string;
  /** Tipos da plataforma (ex.: TikTok vídeo/áudio/imagens). */
  variants?: JobPlatformVariant[];
}

/**
 * Plataformas de download aceitas na criação do trabalho, uma por
 * recurso: o tipo é escolhido à parte, igual ao menu.
 */
export const JOB_PLATFORMS: JobPlatform[] = [
  { value: "play_audio", label: "Play Áudio", input: "name" },
  { value: "play_video", label: "Play Vídeo", input: "name" },
  { value: "spotify", label: "Spotify", input: "url-or-name" },
  {
    value: "ytdl",
    label: "YTDL",
    input: "url",
    variants: [
      { value: "ytdl_audio", label: "Áudio" },
      { value: "ytdl_video", label: "Vídeo" }
    ]
  },
  { value: "instagram", label: "Instagram", input: "url", mediaTypes: ["video", "image", "album"], mediaTypeDefault: "video" },
  { value: "pinterest", label: "Pinterest", input: "url", mediaTypes: ["image", "gif", "video"], mediaTypeDefault: "image" },
  { value: "facebook", label: "Facebook", input: "url", mediaTypes: ["video", "image"], mediaTypeDefault: "video" },
  {
    value: "tiktok",
    label: "TikTok",
    input: "url",
    variants: [
      { value: "tiktok_video", label: "Vídeo" },
      { value: "tiktok_audio", label: "Áudio" },
      { value: "tiktok_images", label: "Imagens" }
    ]
  },
  { value: "threads", label: "Threads", input: "url", mediaTypes: ["auto", "video", "image"], mediaTypeDefault: "auto" },
  { value: "twitter", label: "Twitter / X", input: "url", mediaTypes: ["auto", "video", "image"], mediaTypeDefault: "auto" },
  { value: "soundcloud", label: "SoundCloud", input: "url" },
  { value: "capcut", label: "CapCut", input: "url" },
  { value: "google-drive", label: "Google Drive", input: "url" }
];

export function jobPlatform(value: string): JobPlatform | undefined {
  // Valor antigo do Play unificado: continua valendo, como Play Áudio.
  if (value === "play") return JOB_PLATFORMS.find((platform) => platform.value === "play_audio");
  return JOB_PLATFORMS.find(
    (platform) =>
      platform.value === value ||
      platform.variants?.some((variant) => variant.value === value)
  );
}

export interface ImageJobInput {
  prompt: string;
  width?: string;
  height?: string;
  seed?: string;
  model?: string;
}

export type JobPayloadResult =
  | { payload: Record<string, unknown> }
  | { error: string };

function optionalPositiveInt(
  value: string | undefined,
  label: string,
  min: number,
  max: number
): { value?: number; error?: string } {
  const raw = value?.trim();
  if (!raw) return {};
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    return { error: `${label} deve ser um número inteiro entre ${min} e ${max}.` };
  }
  return { value: parsed };
}

/** Monta o corpo de criação de um trabalho de imagem, validando antes de enviar. */
export function buildImageJobPayload(input: ImageJobInput): JobPayloadResult {
  const prompt = input.prompt.trim();
  if (!prompt) return { error: "Descreva a imagem que deseja gerar." };
  if (prompt.length > 2000) {
    return { error: "A descrição da imagem deve ter no máximo 2.000 caracteres." };
  }

  const payload: Record<string, unknown> = { type: "image", prompt };
  const width = optionalPositiveInt(input.width, "A largura", 64, 2048);
  if (width.error) return { error: width.error };
  if (width.value !== undefined) payload.width = width.value;
  const height = optionalPositiveInt(input.height, "A altura", 64, 2048);
  if (height.error) return { error: height.error };
  if (height.value !== undefined) payload.height = height.value;
  const seed = optionalPositiveInt(input.seed, "A semente", 0, 2_147_483_647);
  if (seed.error) return { error: seed.error };
  if (seed.value !== undefined) payload.seed = seed.value;

  const model = input.model?.trim();
  if (model) {
    if (model !== "flux" && model !== "turbo") {
      return { error: "O modelo deve ser flux ou turbo." };
    }
    payload.model = model;
  }
  return { payload };
}

export interface DownloadJobInput {
  platform: string;
  /** Tipo da plataforma unificada (ex.: tiktok_images). */
  variant?: string;
  url?: string;
  name?: string;
  mediaType?: string;
  /** Qualidade do YouTube: altura do vídeo ou bitrate do MP3. */
  quality?: string;
}

const VIDEO_JOB_QUALITIES = ["360", "480", "720", "1080"];
const AUDIO_JOB_QUALITIES = ["128", "192", "320"];

/** Monta o corpo de criação de um trabalho de download, validando antes de enviar. */
export function buildDownloadJobPayload(input: DownloadJobInput): JobPayloadResult {
  const platform = jobPlatform(input.platform);
  if (!platform) return { error: "Escolha uma plataforma válida." };

  // Plataforma unificada: o código enviado é o do tipo escolhido.
  // Aceita também o código direto (ex.: platform "tiktok_images").
  let platformCode = platform.value;
  if (platform.variants) {
    const requested = input.variant?.trim() || input.platform;
    const variant =
      platform.variants.find((entry) => entry.value === requested) ??
      platform.variants[0];
    if (input.variant?.trim() && variant.value !== requested) {
      return { error: "Escolha um tipo válido para esta plataforma." };
    }
    platformCode = variant.value;
  }

  const url = input.url?.trim() ?? "";
  const name = input.name?.trim() ?? "";
  const payload: Record<string, unknown> = {
    type: "download",
    platform: platformCode
  };

  if (platform.input === "name") {
    if (!name) return { error: "Informe o nome para pesquisar." };
    payload.name = name.slice(0, 500);
  } else if (platform.input === "url-or-name") {
    if (!url && !name) {
      return { error: "Informe o link da faixa ou o nome da música." };
    }
    if (url) payload.url = url;
    if (name) payload.name = name;
  } else {
    if (!url) return { error: "Informe o link do conteúdo." };
    payload.url = url;
  }

  const quality = input.quality?.trim() ?? "";
  if (quality) {
    const audioPlatform = platformCode === "ytdl_audio" || platformCode === "play_audio";
    const videoPlatform = platformCode === "ytdl_video" || platformCode === "play_video";
    if (!audioPlatform && !videoPlatform) {
      return { error: "A qualidade só funciona nas plataformas YTDL e Play." };
    }
    const allowed = audioPlatform ? AUDIO_JOB_QUALITIES : VIDEO_JOB_QUALITIES;
    if (!allowed.includes(quality)) {
      return {
        error: audioPlatform
          ? "A qualidade do áudio deve ser 128, 192 ou 320."
          : "A qualidade do vídeo deve ser 360, 480, 720 ou 1080."
      };
    }
    payload.quality = quality;
  }

  if (platform.mediaTypes) {
    const mediaType = input.mediaType?.trim() || platform.mediaTypeDefault;
    if (!mediaType || !platform.mediaTypes.includes(mediaType)) {
      return {
        error: `O tipo de mídia deve ser: ${platform.mediaTypes.join(", ")}.`
      };
    }
    payload.mediaType = mediaType;
  }
  return { payload };
}

/**
 * Recursos cuja origem recusa o servidor com frequência: o playground
 * deles oferece enviar como trabalho, com consentimento claro, em vez
 * de terminar só no erro. Devolve o corpo do trabalho a partir dos
 * campos já preenchidos, ou null quando o recurso não tem essa oferta
 * ou falta o campo principal.
 */
export function jobOfferForDoc(
  path: string,
  values: Record<string, string>
): { payload: Record<string, unknown>; label: string } | null {
  const name = values.name?.trim() ?? "";
  const url = values.url?.trim() ?? "";
  const quality = values.quality?.trim() ?? "";
  const withQuality = (payload: Record<string, unknown>) =>
    quality ? { ...payload, quality } : payload;

  switch (path) {
    case "/api/download/play_audio":
      return name
        ? { payload: withQuality({ type: "download", platform: "play_audio", name }), label: "Play Áudio" }
        : null;
    case "/api/download/play_video":
      return name
        ? { payload: withQuality({ type: "download", platform: "play_video", name }), label: "Play Vídeo" }
        : null;
    case "/api/download/spotify": {
      if (!url && !name) return null;
      const payload: Record<string, unknown> = { type: "download", platform: "spotify" };
      if (url) payload.url = url;
      if (name) payload.name = name;
      return { payload, label: "Spotify" };
    }
    case "/api/download/ytdl_audio":
      return url
        ? { payload: withQuality({ type: "download", platform: "ytdl_audio", url }), label: "YTDL Áudio" }
        : null;
    case "/api/download/ytdl_video":
      return url
        ? { payload: withQuality({ type: "download", platform: "ytdl_video", url }), label: "YTDL Vídeo" }
        : null;
    default:
      return null;
  }
}

export type JobResultKind =
  | "image"
  | "media"
  | "download"
  | "tiktok-images"
  | "summary"
  | "text"
  | "none";

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function hasText(record: Record<string, unknown>, key: string): boolean {
  return typeof record[key] === "string" && (record[key] as string).trim().length > 0;
}

/** Classifica o resultado real do trabalho para o preview limpo certo. */
export function classifyJobResult(result: unknown): JobResultKind {
  const record = asRecord(result);
  if (!record) return "none";
  if (Array.isArray(record.imagens) && record.imagens.length > 0) {
    return "tiktok-images";
  }
  if (hasText(record, "summary")) return "summary";
  if (hasText(record, "imageUrl") || hasText(record, "img")) return "image";
  if (Array.isArray(record.media) && record.media.length > 0) return "download";
  if (hasText(record, "filename") && hasText(record, "downloadUrl")) return "download";
  if (hasText(record, "downloadUrl")) return "media";
  if (Array.isArray(record.images) && record.images.length > 0) return "media";
  if (hasText(record, "text")) return "text";
  return "none";
}
