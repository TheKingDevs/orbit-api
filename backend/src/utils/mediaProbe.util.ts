import { childProcessEnv } from '@utils/subprocess.util';

/**
 * Sondagem única de um arquivo de mídia local: duração, faixas,
 * codec, altura e bitrate de áudio numa só chamada. É o que permite
 * entregar o arquivo como veio quando ele já está no formato e na
 * qualidade pedidos, em vez de recodificar sempre — recodificação
 * integral no servidor hospedado (CPU compartilhada) estourava o
 * prazo da rota alternativa mesmo com o download já concluído.
 */
export interface MediaProbe {
  durationSeconds: number;
  hasAudio: boolean;
  hasVideo: boolean;
  audioCodec?: string;
  videoCodec?: string;
  height?: number;
  audioBitrateKbps?: number;
}

export async function probeMediaFile(filePath: string): Promise<MediaProbe | undefined> {
  const ffprobe = Bun.which('ffprobe');
  if (!ffprobe) return undefined;
  try {
    const proc = Bun.spawn(
      [
        ffprobe, '-v', 'error', '-protocol_whitelist', 'file',
        '-show_entries', 'format=duration,bit_rate:stream=codec_type,codec_name,height,bit_rate',
        '-of', 'json', filePath
      ],
      { stdout: 'pipe', stderr: 'ignore', env: childProcessEnv() }
    );
    const timeout = setTimeout(() => proc.kill(), 10_000);
    timeout.unref?.();
    const output = await new Response(proc.stdout).text();
    await proc.exited;
    clearTimeout(timeout);
    const data = JSON.parse(output) as {
      format?: { duration?: string; bit_rate?: string };
      streams?: Array<{ codec_type?: string; codec_name?: string; height?: number; bit_rate?: string }>;
    };
    const streams = Array.isArray(data.streams) ? data.streams : [];
    const audio = streams.find(stream => stream.codec_type === 'audio');
    const video = streams.find(stream => stream.codec_type === 'video');
    const durationSeconds = Number.parseFloat(data.format?.duration ?? '');
    const audioBitrate = Number(audio?.bit_rate ?? 0);
    return {
      durationSeconds: Number.isFinite(durationSeconds) && durationSeconds > 0 ? durationSeconds : 0,
      hasAudio: Boolean(audio),
      hasVideo: Boolean(video),
      audioCodec: audio?.codec_name,
      videoCodec: video?.codec_name,
      height: typeof video?.height === 'number' && video.height > 0 ? video.height : undefined,
      audioBitrateKbps: Number.isFinite(audioBitrate) && audioBitrate > 0
        ? Math.round(audioBitrate / 1000)
        : undefined
    };
  } catch {
    return undefined;
  }
}

/**
 * O áudio já é MP3 e atende ao bitrate pedido (ou nenhum bitrate foi
 * pedido): entregar como veio. Recodificar só quando o formato não
 * é MP3 ou o arquivo está bem acima do bitrate pedido — abaixo
 * dele, recodificar não cria qualidade, só gasta o prazo.
 */
export function audioAlreadyMp3(probe: MediaProbe, quality?: string): boolean {
  if (!probe.hasAudio || probe.audioCodec !== 'mp3') return false;
  if (!quality) return true;
  const wanted = Number(quality);
  if (!Number.isFinite(wanted) || wanted <= 0) return true;
  if (probe.audioBitrateKbps === undefined) return true;
  return probe.audioBitrateKbps <= wanted * 1.15;
}

/**
 * O vídeo já tem imagem e som e está dentro da altura pedida (ou
 * nenhuma altura foi pedida): entregar como veio, sem reduzir por
 * um teto que o usuário não pediu.
 */
export function videoAlreadyWithinCeiling(probe: MediaProbe, quality?: string): boolean {
  if (!probe.hasVideo || !probe.hasAudio || !probe.height) return false;
  if (!quality) return true;
  const ceiling = Number(quality);
  if (!Number.isFinite(ceiling) || ceiling <= 0) return true;
  return probe.height <= ceiling;
}
