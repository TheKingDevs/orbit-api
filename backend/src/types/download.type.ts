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

export const DownloadSchema = z.object({
  url: z.preprocess(sanitizeUrl, z.string().max(4096).optional()),
  name: z.string().min(1, { message: 'Nome da música não pode ficar vazio.' }).max(500).optional(),
  platform: z.enum(['youtube', 'tiktok', 'instagram', 'pinterest', 'facebook', 'soundcloud'], {
    error: "Plataforma inválida."
  }).optional().default('youtube'),
  type: z.enum(['video', 'audio', 'image', 'gif', 'auto', 'album'], {
    error: "Tipo deve ser 'video', 'audio', 'image', 'gif', 'album' ou 'auto'."
  })
}).refine(data => data.url || data.name, {
  message: 'Informe a URL ou o nome da música.',
  path: ['url']
}).transform((data, ctx) => {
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
