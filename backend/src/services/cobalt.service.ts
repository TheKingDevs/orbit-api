import { DangerError, WarningError } from '@errors/index';
import { Logger } from '@utils/logger';
import { readTextWithLimit } from '@utils/responseLimit.util';

export type CobaltDownloadMode = 'auto' | 'audio' | 'mute';

export interface CobaltPickerItem {
  type: 'photo' | 'video' | 'gif' | 'audio';
  url: string;
  thumb?: string;
}

export type CobaltResult =
  | { status: 'redirect' | 'tunnel'; url: string; filename?: string; audio?: string }
  | { status: 'picker'; picker: CobaltPickerItem[] }
  | { status: 'error'; code: string };

const MAX_RESPONSE_BYTES = 1 * 1024 * 1024;

/**
 * Valores que a instância própria aceita, do maior para o menor.
 * O contrato público pede vídeo 360/480/720/1080 e áudio
 * 128/192/320: o vídeo mapeia exato, mas o áudio não tem 192 na
 * instância — nesse caso entra o maior valor dentro do teto
 * pedido (128), nunca o seguinte acima dele (256 entregaria
 * arquivo maior que o pedido). Qualidade pedida é teto, não
 * sugestão trocada em silêncio para cima nem para baixo havendo
 * opção maior dentro do teto.
 */
const OWN_INSTANCE_VIDEO_QUALITIES = [4320, 2160, 1440, 1080, 720, 480, 360, 240, 144];
const OWN_INSTANCE_AUDIO_BITRATES = [320, 256, 128, 96, 64, 8];

function closestWithinCeiling(accepted: number[], requested: string | undefined, fallback: number): string {
  const wanted = Number(requested);
  if (!Number.isFinite(wanted) || wanted <= 0) return String(fallback);
  const within = accepted.find(value => value <= wanted);
  return String(within ?? accepted[accepted.length - 1]);
}

/** Altura pedida (ou o padrão 720) no valor que a instância aceita. */
export function ownInstanceVideoQuality(quality?: string): string {
  return closestWithinCeiling(OWN_INSTANCE_VIDEO_QUALITIES, quality, 720);
}

/**
 * Bitrate pedido (ou o padrão 192 do recurso) no valor que a
 * instância aceita: 320→320, 192→128, 128→128.
 */
export function ownInstanceAudioBitrate(quality?: string): string {
  return closestWithinCeiling(OWN_INSTANCE_AUDIO_BITRATES, quality ?? '192', 128);
}

// Lidos na chamada, não na carga do módulo: ligar/desligar a
// instância própria é decisão de configuração do serviço, e o
// processo não precisa reiniciar para o caminho valer (nem um
// teste precisa recarregar o módulo para exercitá-lo).
function cobaltApiUrl(): string {
  return (process.env.COBALT_API_URL || '').trim().replace(/\/+$/, '');
}

function cobaltApiKey(): string {
  return process.env.COBALT_API_KEY?.trim() || '';
}

/**
 * Cliente da instância própria de resolução de mídia (serviço separado,
 * sem modificação). Só é usado quando COBALT_API_URL está configurado;
 * sem ele, os extratores locais assumem. A instância pública não é usada.
 */
/**
 * URL de mídia devolvida pela instância própria é aceita em HTTPS
 * sempre; em HTTP, só quando é a própria instância configurada
 * (mesma origem) — é o túnel interno dela, que não sai para a
 * internet. HTTP para qualquer outro host continua recusado: a
 * resposta da instância não pode apontar o download para onde
 * quiser sem TLS.
 */
export function isAcceptedResolvedUrl(url: unknown): url is string {
  if (typeof url !== 'string') return false;
  let parsed: URL;
  try { parsed = new URL(url); } catch { return false; }
  if (parsed.protocol === 'https:') return true;
  if (parsed.protocol !== 'http:') return false;
  const own = cobaltApiUrl();
  if (!own) return false;
  try { return parsed.origin === new URL(own).origin; } catch { return false; }
}

export class CobaltService {
  isConfigured(): boolean {
    return cobaltApiUrl().length > 0;
  }

  /** Instância configurada com chave: sem ela, instância protegida recusa tudo. */
  isAuthenticated(): boolean {
    return this.isConfigured() && cobaltApiKey().length > 0;
  }

  async resolve(
    url: string,
    options: {
      downloadMode?: CobaltDownloadMode;
      audioFormat?: string;
      audioBitrate?: string;
      videoQuality?: string;
      /** Prazo do chamador: a consulta nunca passa do orçamento dele. */
      timeoutMs?: number;
      signal?: AbortSignal;
    } = {}
  ): Promise<CobaltResult> {
    if (!this.isConfigured()) {
      throw new DangerError('Não foi possível obter a mídia deste link agora. Tente novamente mais tarde.', 502);
    }

    const body = {
      url,
      downloadMode: options.downloadMode ?? 'auto',
      videoQuality: options.videoQuality ?? '1080',
      audioFormat: options.audioFormat ?? 'mp3',
      audioBitrate: options.audioBitrate ?? '128',
      filenameStyle: 'basic'
    };

    let response: Response;
    try {
      response = await fetch(`${cobaltApiUrl()}/`, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          ...(cobaltApiKey() ? { Authorization: `Api-Key ${cobaltApiKey()}` } : {})
        },
        body: JSON.stringify(body),
        // Resolução é consulta leve: 10s já é folga larga, e o
        // fallback local não fica esperando além disso. Quem tem
        // orçamento menor (play/spotify) manda o prazo dele e o
        // cancelamento real chega junto.
        signal: options.signal
          ? AbortSignal.any([options.signal, AbortSignal.timeout(Math.max(1_000, Math.min(10_000, options.timeoutMs ?? 10_000)))])
          : AbortSignal.timeout(Math.max(1_000, Math.min(10_000, options.timeoutMs ?? 10_000)))
      });
    } catch (error: any) {
      if (options.signal?.aborted) throw error;
      if (error instanceof Error && error.name === 'TimeoutError') {
        throw new DangerError('O download demorou demais. Tente novamente.', 504);
      }
      Logger.warning('Falha ao consultar o serviço de resolução de mídia.', 'Cobalt');
      throw new DangerError('Não foi possível resolver a mídia agora.', 502);
    }

    const text = await readTextWithLimit(response, MAX_RESPONSE_BYTES).catch(() => '');
    let data: any = null;
    try { data = JSON.parse(text); } catch { /* corpo inválido abaixo */ }

    if (!response.ok || !data || typeof data !== 'object') {
      throw new DangerError('Não foi possível obter a mídia deste link agora. Tente novamente.', 502);
    }

    if (data.status === 'redirect' || data.status === 'tunnel') {
      if (!isAcceptedResolvedUrl(data.url)) {
        throw new DangerError('Não foi possível obter a mídia deste link. Confira se ele é público.', 502);
      }
      return { status: data.status, url: data.url, filename: data.filename, audio: data.audio };
    }

    if (data.status === 'picker' && Array.isArray(data.picker)) {
      const picker: CobaltPickerItem[] = data.picker
        .filter((item: any) => item && isAcceptedResolvedUrl(item.url))
        .map((item: any) => ({ type: item.type, url: item.url, thumb: item.thumb }));
      if (picker.length === 0) {
        throw new DangerError('Esta publicação não contém mídia para baixar.', 502);
      }
      return { status: 'picker', picker };
    }

    if (data.status === 'error') {
      const code = typeof data.error?.code === 'string' ? data.error.code : 'error.api.unknown';
      Logger.warning(`Resolução de mídia falhou (${code}).`, 'Cobalt');
      throw new WarningError('Não foi possível obter a mídia deste link.', 502);
    }

    throw new DangerError('Não foi possível obter a mídia deste link agora. Tente novamente.', 502);
  }

  /**
   * Escolhe o primeiro item do tipo pedido no picker (carrossel).
   * Vídeo e gif se substituem (o gif animado costuma vir como vídeo
   * curto), mas foto nunca substitui vídeo/gif nem o contrário: sem
   * item do tipo pedido, devolve undefined para o chamador responder
   * o erro de tipo incompatível em vez de entregar a mídia errada.
   */
  pickItem(picker: CobaltPickerItem[], wanted: 'photo' | 'video' | 'gif'): CobaltPickerItem | undefined {
    return picker.find(item => item.type === wanted)
      ?? picker.find(item => wanted === 'video' ? item.type === 'gif' : wanted === 'gif' ? item.type === 'video' : false);
  }
}

export const cobaltService = new CobaltService();
