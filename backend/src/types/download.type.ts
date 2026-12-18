import { z } from 'zod';
import { validateSafeUrl, TrustedPlatform } from '@utils/urlSecurity.util';

const sanitizeUrl = (val: unknown) => {
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return undefined;
    const match = trimmed.match(/https?:\/\/[^\s]+/i);
    return match ? match[0] : trimmed;
  }
  return val;
};

/** Qualidades aceitas: vídeo é o teto da altura; áudio, o bitrate do MP3. */
export const VIDEO_QUALITIES = ['360', '480', '720', '1080'] as const;
export const AUDIO_QUALITIES = ['128', '192', '320'] as const;

export const DownloadSchema = z.object({
  url: z.preprocess(sanitizeUrl, z.string().max(4096).optional()),
  name: z.string().min(1, { message: 'Nome da música não pode ficar vazio.' }).max(500).optional(),
  platform: z.enum(['youtube', 'tiktok', 'instagram', 'pinterest', 'facebook', 'soundcloud'], {
    error: "Plataforma inválida."
  }).optional().default('youtube'),
  type: z.enum(['video', 'audio', 'image', 'gif', 'auto', 'album'], {
    error: "Tipo deve ser 'video', 'audio', 'image', 'gif', 'album' ou 'auto'."
  }),
  quality: z.union([z.string(), z.number()])
    .transform(value => String(value).trim())
    .optional()
}).refine(data => data.url || data.name, {
  message: 'Informe a URL ou o nome da música.',
  path: ['url']
}).transform((data, ctx) => {
  if (data.quality !== undefined && data.quality !== '') {
    const allowed: readonly string[] =
      data.platform !== 'youtube'
        ? []
        : data.type === 'video'
          ? VIDEO_QUALITIES
          : data.type === 'audio'
            ? AUDIO_QUALITIES
            : [];
    if (!allowed.includes(data.quality)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['quality'],
        message: data.platform !== 'youtube'
          ? 'O parâmetro "quality" só funciona nos downloads do YouTube (YTDL e Play).'
          : data.type === 'video'
            ? 'O parâmetro "quality" do vídeo deve ser: 360, 480, 720 ou 1080.'
            : 'O parâmetro "quality" do áudio deve ser: 128, 192 ou 320.'
      });
    }
  }
  if (data.url) {
    try {
      const validated = validateSafeUrl(data.url, {
        platform: data.platform as TrustedPlatform,
        fieldName: 'url'
      });
      return { ...data, url: validated };
    } catch (err: any) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['url'],
        message: err.message || 'URL não permitida.'
      });
    }
  }
  return data;
});

export type DownloadRequestDTO = z.infer<typeof DownloadSchema>;

export type BtchDownloadPlatform = 'threads' | 'google-drive' | 'twitter';

export interface DownloadContext {
  baseUrl?: string;
  /** Cancelamento do trabalho: interrompe downloads em andamento. */
  signal?: AbortSignal;
}

export interface DownloadResponseDTO {
  success: boolean;
  message: string;
  mediaType?: 'video' | 'audio' | 'image' | 'gif';
  downloadUrl?: string;
  /** Todas as imagens do álbum/carrossel (downloadUrl é a primeira). */
  images?: string[];
  /** Quantidade de imagens em `images`. */
  total?: number;
  thumbnail?: string | null;
  cached?: boolean;
  metadata?: {
    title?: string | null;
    duration?: number | null;
    author?: string | null;
    thumbnail?: string | null;
  };
}
