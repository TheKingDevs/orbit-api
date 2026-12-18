import { join } from 'node:path';
import { markCacheHit } from '@utils/cacheHit.util';
import { randomUUID } from 'node:crypto';
import { DangerError, WarningError } from '@errors/index';
import { Logger } from '@utils/logger';
import { readJsonWithLimit, readTextWithLimit } from '@utils/responseLimit.util';
import { getTempDir } from '@utils/temp.util';
import { fetchSafeUrl, validateSafeUrl } from '@utils/urlSecurity.util';
import { TtlCache, shareInflight, estimatedByteSize } from '@utils/ttlCache.util';
import { storageService, type StoredMedia } from '@services/storage.service';
import { ytDlpService } from '@services/ytdlp.service';
import { youtubeService } from '@services/youtube.service';
import type { MediaMetadata } from '@interface/IDownload';
import { ownInstanceCircuit, providerMediaCircuit, youtubeMirrorCircuit, youtubeOriginCircuit } from '@utils/originCircuit.util';
import { devWorldBRService, isProviderRouteFailure } from '@services/devworldbr.service';
import { audioAlreadyMp3, probeMediaFile } from '@utils/mediaProbe.util';
import { hedgedDownload } from '@utils/async.util';
import { invidiousService } from '@services/invidious.service';
import { cobaltService } from '@services/cobalt.service';
import { childProcessEnv } from '@utils/subprocess.util';
import { runHeavyWork } from '@utils/heavyWork.util';
import { createWriteStream, rmSync, statSync } from 'node:fs';
import { childThreadCount, lowPriorityArgv } from '@utils/cpuBudget.util';

export interface SpotifyDownload {
  stored: StoredMedia;
  metadata: MediaMetadata;
  cached?: boolean;
}

const MAX_EMBED_BYTES = 512 * 1024;
/**
 * Prazo total de um download de faixa (metadados + busca + áudio).
 * Sem ele, cada candidato empilhava tentativas de minutos e a
 * requisição ficava sem resposta por mais de 200s (e o trabalho,
 * "running" por mais de 7 min). Estourado o prazo, falha rápida
 * com erro de tempo limite — nunca espera sem fim.
 */
export const SPOTIFY_DEADLINE_MS = 40_000;
export const SPOTIFY_JOB_DEADLINE_MS = 60_000;
export const SPOTIFY_CANDIDATE_CAP_MS = 18_000;
const DURATION_TOLERANCE_SECONDS = 10;

/**
 * Mensagem de falha da origem, simples e com a causa. Dentro de um
 * trabalho não faz sentido sugerir "envie como trabalho": o erro
 * real é dito direto. Recusa conhecida também não sugere trabalho
 * fora dele — a alternativa de rede já foi tentada aqui e o trabalho
 * repetiria o mesmo caminho; só o prazo sugere, porque o trabalho
 * tem teto maior.
 */
export function spotifyOriginFailureMessage(
  isJob: boolean,
  kind: 'refused' | 'timeout' | 'failed'
): string {
  if (kind === 'refused') {
    return 'A origem do áudio está recusando pedidos deste servidor agora, então esta faixa não pôde ser baixada. Tente novamente mais tarde.';
  }
  if (kind === 'failed') {
    return 'O áudio correspondente a esta faixa não pôde ser baixado agora. Tente novamente mais tarde.';
  }
  const base = 'Não foi possível obter o áudio desta faixa dentro do tempo limite.';
  return isJob
    ? `${base} Tente novamente mais tarde.`
    : `${base} Tente novamente em instantes ou envie como trabalho em POST /api/jobs.`;
}

/**
 * Causa final quando os candidatos falham, já na primeira falha —
 * sem esperar o disjuntor abrir para a mensagem dizer a verdade:
 * - alternativa nem tentada por falta de prazo: é prazo, mesmo que
 *   o candidato tenha sido recusado antes de o tempo acabar;
 * - candidatos recusados na extração e alternativa também sem
 *   entregar: é recusa conhecida da origem;
 * - candidato estourando o próprio teto: é prazo;
 * - o resto (conversão, conteúdo indisponível, causa desconhecida)
 *   continua genérico: não se inventa recusa sem evidência.
 */
export function spotifyFinalFailureKind(
  candidateErrors: unknown[],
  alternativeTried: boolean
): 'refused' | 'timeout' | 'failed' {
  if (!alternativeTried) return 'timeout';
  const kinds = candidateErrors.map(
    error => (error as { failureKind?: string } | null)?.failureKind
  );
  if (kinds.includes('extraction')) return 'refused';
  const timedOut = candidateErrors.some(
    error => (error as { statusCode?: number } | null)?.statusCode === 504
  );
  return timedOut ? 'timeout' : 'failed';
}

/**
 * Cache de faixas resolvidas (25 min, 200 entradas): repetir o mesmo
 * link devolve o mesmo arquivo sem tocar na origem de novo. O arquivo
 * em /storage/ vive 30 min, então a entrada do cache sempre aponta
 * para um arquivo ainda válido. Só sucessos são guardados.
 */
const spotifyDownloadCache = new TtlCache<SpotifyDownload>(25 * 60 * 1000, 200, 4 * 1024 * 1024, estimatedByteSize);

/** Downloads em andamento, por faixa/nome: pedidos iguais compartilham um só. */
const inflightSpotify = new Map<string, Promise<SpotifyDownload>>();

/** Invalida o cache de faixas do Spotify (ex.: testes ou mudança de comportamento). */
export function clearSpotifyDownloadCache(): void {
  spotifyDownloadCache.clear();
}

/** Extrai o id da faixa (22 caracteres) de uma URL de track. */
export function extractSpotifyTrackId(rawUrl: string): string | undefined {
  const match = rawUrl.match(/open\.spotify\.com\/track\/([A-Za-z0-9]{22})(?:[?#/]|$)/i)
    || rawUrl.match(/^spotify:track:([A-Za-z0-9]{22})$/i);
  return match?.[1];
}

export interface SpotifyCandidate {
  videoId: string;
  title: string;
  duration: number;
  channel: string;
}

function normalizeText(value: string): string {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

const VERSION_PENALTIES = ['live', 'ao vivo', 'cover', 'karaoke', 'remix', 'sped up', 'slowed', 'nightcore', '8d audio', 'instrumental', 'tribute'];

/**
 * Ordena os resultados da busca de vídeo pela correspondência com a
 * faixa: duração próxima da original, título e artista presentes e
 * versão oficial de áudio primeiro; versões ao vivo/cover/remix por
 * último. Antes só o primeiro resultado era aceito e, quando ele era o
 * clipe (mais longo que a faixa), o download inteiro falhava.
 */
export function rankSpotifyCandidates(
  candidates: SpotifyCandidate[],
  track: { title: string; artist: string; duration?: number }
): SpotifyCandidate[] {
  const titleNorm = normalizeText(track.title);
  const artistNorm = normalizeText(track.artist);
  const scored = candidates
    .filter(candidate => /^[A-Za-z0-9_-]{1,20}$/.test(candidate.videoId) && candidate.duration > 0)
    .filter(candidate => !track.duration
      || Math.abs(candidate.duration - track.duration) <= DURATION_TOLERANCE_SECONDS)
    .map(candidate => {
      const title = normalizeText(candidate.title);
      const channel = normalizeText(candidate.channel);
      let score = 0;
      if (track.duration) score -= Math.abs(candidate.duration - track.duration) * 10;
      if (title.includes(titleNorm)) score += 40;
      if (title.includes(artistNorm) || channel.includes(artistNorm)) score += 25;
      if (/official audio|audio oficial/.test(title) || channel.endsWith(' - topic')) score += 30;
      if (/official (music )?video|clipe oficial/.test(title)) score -= 15;
      for (const penalty of VERSION_PENALTIES) {
        if (title.includes(penalty) && !titleNorm.includes(penalty)) score -= 50;
      }
      return { candidate, score };
    })
    .sort((a, b) => b.score - a.score);
  const seen = new Set<string>();
  return scored
    .map(entry => entry.candidate)
    .filter(candidate => (seen.has(candidate.videoId) ? false : (seen.add(candidate.videoId), true)));
}

function parseEmbedMetadata(html: string): { title?: string; artist?: string; duration?: number } {
  const titleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i);
  let title: string | undefined;
  let artist: string | undefined;
  if (titleMatch?.[1]) {
    const cleaned = titleMatch[1].replace(/\| Spotify\s*$/i, '').trim();
    const separator = cleaned.lastIndexOf(' - ');
    if (separator > 0) {
      title = cleaned.slice(0, separator).trim();
      artist = cleaned.slice(separator + 3).trim();
    } else {
      title = cleaned;
    }
  }
  const durationMatch = html.match(/"duration"\s*:\s*(\d+)/);
  const durationMs = durationMatch ? Number(durationMatch[1]) : NaN;
  return {
    title: title?.slice(0, 200),
    artist: artist?.slice(0, 200),
    duration: Number.isFinite(durationMs) && durationMs > 0 ? Math.round(durationMs / 1000) : undefined
  };
}

/**
 * Download de áudio de faixa do Spotify, sem chave e sem conta.
 * O áudio vem da faixa correspondente no YouTube (mesmo princípio de
 * ferramentas de backup de biblioteca): os metadados são os do Spotify
 * e a correspondência é validada pela duração.
 */
class SpotifyService {
  async downloadTrack(rawUrl: string, options: { signal?: AbortSignal; deadlineMs?: number } = {}): Promise<SpotifyDownload> {
    const startedAt = Date.now();
    const url = validateSafeUrl(rawUrl, { platform: 'spotify', fieldName: 'url' });
    const trackId = extractSpotifyTrackId(url);
    if (!trackId) {
      throw new WarningError('Informe o link de uma faixa do Spotify (open.spotify.com/track/...) ou pesquise pelo nome da música.', 400);
    }

    const cached = spotifyDownloadCache.get(trackId);
    if (cached) { markCacheHit(); return { ...cached, cached: true }; }
    if (!options.signal) {
      return shareInflight(inflightSpotify, trackId, () => this.downloadTrackInner(trackId, startedAt, options));
    }
    return this.downloadTrackInner(trackId, startedAt, options);
  }

  private async downloadTrackInner(
    trackId: string,
    startedAt: number,
    options: { signal?: AbortSignal; deadlineMs?: number }
  ): Promise<SpotifyDownload> {
    const cached = spotifyDownloadCache.get(trackId);
    if (cached) { markCacheHit(); return { ...cached, cached: true }; }
    const metadata = await this.fetchTrackMetadata(trackId);
    if (!metadata.title || !metadata.artist) {
      throw new WarningError('Não foi possível obter os dados desta faixa do Spotify.', 502);
    }
    const result = await this.downloadByMetadata(
      { ...metadata, title: metadata.title, artist: metadata.artist },
      startedAt,
      options.signal,
      options.deadlineMs
    );
    spotifyDownloadCache.set(trackId, result);
    return result;
  }

  /**
   * Alternativa ao link: pesquisa a música pelo nome em catálogo público
   * de faixas (sem chave) para obter título, artista, duração e capa, e
   * baixa o áudio correspondente pelo mesmo caminho do link.
   */
  async downloadByName(rawName: string, options: { signal?: AbortSignal; deadlineMs?: number } = {}): Promise<SpotifyDownload> {
    const startedAt = Date.now();
    const name = rawName.trim().slice(0, 500);
    if (!name) {
      throw new WarningError('Informe o link da faixa ou o nome da música para pesquisar.', 400);
    }
    const cacheKey = `name:${name.toLowerCase().replace(/\s+/g, ' ')}`;
    const cached = spotifyDownloadCache.get(cacheKey);
    if (cached) { markCacheHit(); return { ...cached, cached: true }; }
    if (!options.signal) {
      return shareInflight(inflightSpotify, cacheKey, () => this.downloadByNameInner(name, cacheKey, startedAt, options));
    }
    return this.downloadByNameInner(name, cacheKey, startedAt, options);
  }

  private async downloadByNameInner(
    name: string,
    cacheKey: string,
    startedAt: number,
    options: { signal?: AbortSignal; deadlineMs?: number }
  ): Promise<SpotifyDownload> {
    const cached = spotifyDownloadCache.get(cacheKey);
    if (cached) { markCacheHit(); return { ...cached, cached: true }; }
    const metadata = await this.searchTrackByName(name);
    const result = await this.downloadByMetadata(
      { ...metadata, title: metadata.title, artist: metadata.artist },
      startedAt,
      options.signal,
      options.deadlineMs
    );
    spotifyDownloadCache.set(cacheKey, result);
    return result;
  }

  private async searchTrackByName(name: string): Promise<{
    title: string;
    artist: string;
    duration?: number;
    thumbnail?: string;
  }> {
    let data: any;
    try {
      const response = await fetch(
        `https://itunes.apple.com/search?term=${encodeURIComponent(name)}&media=music&entity=song&limit=5`,
        { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(10_000) }
      );
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      data = await readJsonWithLimit(response, 1024 * 1024);
    } catch {
      throw new WarningError('Não foi possível pesquisar esta música agora. Tente novamente ou use o link da faixa.', 502);
    }
    const track = (Array.isArray(data?.results) ? data.results : [])
      .find((item: any) => item?.trackName && item?.artistName);
    if (!track) {
      throw new WarningError('Nenhuma música encontrada para o nome informado.', 404);
    }
    return {
      title: String(track.trackName).slice(0, 200),
      artist: String(track.artistName).slice(0, 200),
      duration: Number(track.trackTimeMillis) > 0 ? Math.round(Number(track.trackTimeMillis) / 1000) : undefined,
      thumbnail: typeof track.artworkUrl100 === 'string'
        ? track.artworkUrl100.replace('100x100', '600x600')
        : undefined
    };
  }

  /**
   * Caminho único de download: busca de vídeo interna (duas consultas em
   * paralelo), candidatos ordenados por correspondência com a faixa e
   * tentativa nos melhores até um entregar o áudio. Sem a cadeia antiga
   * de download completo, que levava minutos e ainda falhava no fim.
   */
  private async downloadByMetadata(
    metadata: {
      title: string;
      artist: string;
      duration?: number;
      thumbnail?: string;
    },
    startedAt: number = Date.now(),
    signal?: AbortSignal,
    deadlineMs: number = SPOTIFY_DEADLINE_MS
  ): Promise<SpotifyDownload> {
    const queries = [
      `${metadata.artist} - ${metadata.title} official audio`,
      `${metadata.artist} - ${metadata.title}`
    ];
    // As duas consultas correm em paralelo, mas a primeira que
    // trouxer candidato válido já libera o download: esperar a mais
    // lenta somava segundos sem mudar a escolha na maioria dos casos.
    const pending = new Map(queries.map((query, index) => [
      index,
      youtubeService.search(query).then(
        value => ({ index, value }),
        () => ({ index, value: undefined })
      )
    ]));
    const candidates: SpotifyCandidate[] = [];
    let ranked: SpotifyCandidate[] = [];
    while (pending.size > 0) {
      const { index, value } = await Promise.race(pending.values());
      pending.delete(index);
      for (const item of value?.data ?? []) {
        candidates.push({
          videoId: item.id,
          title: item.titulo || item.title || '',
          duration: Number(item.segundos) || 0,
          channel: item.canal || item.channel || ''
        });
      }
      ranked = rankSpotifyCandidates(candidates, metadata);
      if (ranked.length > 0) break;
    }
    if (ranked.length === 0) {
      throw new WarningError('Não foi encontrado áudio correspondente a esta faixa.', 502);
    }

    const meta: MediaMetadata = {
      title: metadata.title,
      duration: metadata.duration || ranked[0].duration,
      author: metadata.artist,
      thumbnail: metadata.thumbnail
    };
    const isJob = Boolean(signal);
    const remainingMs = () => deadlineMs - (Date.now() - startedAt);
    if (!youtubeOriginCircuit.allow()) {
      // Origem recusando este servidor: o trabalho (e o pedido direto
      // com tempo de sobra) tenta a alternativa de rede antes de
      // falhar — sem ela, enviar como trabalho repetia a mesma recusa
      // pelo mesmo caminho. Sem promessa: se a alternativa também
      // recusar, o erro real volta.
      const mirrored = await this.tryAlternativeDownload(ranked, meta, remainingMs(), signal, isJob);
      if (mirrored) return mirrored;
      if (signal?.aborted) throw new Error('Operação cancelada.');
      throw new WarningError(spotifyOriginFailureMessage(isJob, 'refused'), 502);
    }
    if (remainingMs() < 8_000) {
      youtubeOriginCircuit.releaseProbe();
      throw new WarningError(spotifyOriginFailureMessage(isJob, 'timeout'), 504);
    }
    // Dois melhores candidatos em paralelo, cada um com teto próprio
    // e cancelamento real do perdedor: em série, três candidatos sem
    // teto consumiam o prazo inteiro antes do erro.
    const top = ranked.slice(0, 2);
    // Causa de cada candidato guardada para a mensagem final dizer
    // a verdade já na primeira falha (recusa/prazo), sem genérico.
    const candidateErrors: unknown[] = [];
    const controllers = top.map(() => new AbortController());
    const onAbort = () => controllers.forEach(c => c.abort());
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
    try {
      // Hedge: o melhor candidato sai na frente; o segundo só entra
      // se o primeiro demorar — corrida pura entregaria o clipe
      // errado só por terminar antes do áudio oficial.
      const winner = await new Promise<{ produced: { path: string; extension: 'm4a' | 'mp3' }; index: number }>((resolvePromise, rejectPromise) => {
        let failures = 0;
        let settled = false;
        const launched = top.map(() => false);
        const launch = (index: number) => {
          if (settled || launched[index]) return;
          launched[index] = true;
          const cap = Math.min(SPOTIFY_CANDIDATE_CAP_MS, Math.max(6_000, remainingMs() - (isJob ? 25_000 : 15_000)));
          this.downloadCandidate(top[index], cap, controllers[index].signal).then(
            produced => {
              if (settled) return;
              settled = true;
              resolvePromise({ produced, index });
            },
            error => {
              if (settled) return;
              candidateErrors.push(error);
              failures += 1;
              const next = launched.findIndex(done => !done);
              if (next >= 0 && !signal?.aborted) launch(next);
              else if (failures >= launched.filter(Boolean).length && launched.every(Boolean)) {
                settled = true;
                rejectPromise(error);
              }
            }
          );
        };
        launch(0);
        if (top.length > 1) {
          const hedge = setTimeout(() => launch(1), 6_000);
          hedge.unref?.();
        }
      });
      controllers.forEach((c, i) => { if (i !== winner.index) c.abort(); });
      youtubeOriginCircuit.recordSuccess();
      const stored = await storageService.registerLocalFile(winner.produced.path, 'audio', winner.produced.extension);
      return { stored, metadata: meta };
    } catch (error) {
      controllers.forEach(c => c.abort());
      if (signal?.aborted) {
        youtubeOriginCircuit.releaseProbe();
        throw error;
      }
      // Terceiro candidato só se ainda há orçamento real.
      const third = ranked[2];
      if (third && remainingMs() >= (isJob ? 37_000 : 27_000)) {
        try {
          const produced = await this.downloadCandidate(
            third,
            Math.min(SPOTIFY_CANDIDATE_CAP_MS, Math.max(6_000, remainingMs() - (isJob ? 25_000 : 15_000))),
            signal
          );
          youtubeOriginCircuit.recordSuccess();
          const stored = await storageService.registerLocalFile(produced.path, 'audio', produced.extension);
          return { stored, metadata: meta };
        } catch (thirdError) {
          if (signal?.aborted) {
            youtubeOriginCircuit.releaseProbe();
            throw thirdError;
          }
          candidateErrors.push(thirdError);
          Logger.warning('Candidatos de áudio do Spotify falharam.', 'Spotify');
        }
      }
      youtubeOriginCircuit.recordFailure();
      // Última tentativa pela alternativa de rede, se ainda há tempo:
      // é ela que dá ao trabalho uma chance real quando a origem
      // recusa o IP deste servidor.
      const alternativeTried = remainingMs() >= 12_000;
      if (alternativeTried) {
        const mirrored = await this.tryAlternativeDownload(ranked, meta, remainingMs(), signal, isJob);
        if (mirrored) return mirrored;
        if (signal?.aborted) throw new Error('Operação cancelada.');
      }
      const failureKind = spotifyFinalFailureKind(candidateErrors, alternativeTried);
      throw new WarningError(
        spotifyOriginFailureMessage(isJob, failureKind),
        failureKind === 'timeout' ? 504 : 502
      );
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  /**
   * Alternativa de rede para o áudio da faixa quando a origem recusa
   * este servidor: primeiro a instância própria de resolução, quando
   * configurada (saída de rede dela — a opção que pode garantir
   * sucesso, e só entra por configuração do usuário), depois o
   * espelho público. Cada candidato tem teto próprio dentro do
   * orçamento: sem ele, dois candidatos pendurados consumiam o prazo
   * inteiro antes do erro. Devolve null quando nenhuma alternativa
   * entrega, para quem chama mostrar o erro real.
   */
  private async tryAlternativeDownload(
    ranked: SpotifyCandidate[],
    meta: MediaMetadata,
    budgetMs: number,
    signal?: AbortSignal,
    isJob = false
  ): Promise<SpotifyDownload | null> {
    const deadline = Date.now() + budgetMs;
    const remaining = () => deadline - Date.now();
    const candidateCapMs = isJob ? 25_000 : 15_000;
    // Rota do provedor contratado primeiro: saída de rede dele,
    // não a deste servidor recusado pela origem. Sem instância
    // própria, o espelho entra em corrida com atraso de 6s: em
    // série, a rota lenta consumia o orçamento e o espelho (que
    // leva ~19s medidos para resolver, baixar e converter o áudio)
    // começava sem prazo para entregar. Quem entrega cancela a
    // outra.
    if (
      devWorldBRService.hasProviderKey()
      && !cobaltService.isConfigured()
      && remaining() >= 8_000
    ) {
      return hedgedDownload(
        async branchSignal => {
          const provided = await this.tryProviderDownload(
            ranked, meta, remaining(), candidateCapMs, branchSignal
          );
          if (!provided) throw new WarningError('Não foi possível baixar este áudio agora.', 502);
          return provided;
        },
        async branchSignal => {
          const mirrored = await this.tryMirrorDownload(ranked, meta, remaining, branchSignal);
          if (!mirrored) throw new WarningError('Não foi possível baixar este áudio agora.', 502);
          return mirrored;
        },
        6_000,
        signal
      ).catch(() => null);
    }
    if (devWorldBRService.hasProviderKey() && remaining() >= 8_000) {
      const provided = await this.tryProviderDownload(ranked, meta, remaining(), candidateCapMs, signal);
      if (provided) return provided;
      if (signal?.aborted) return null;
    }
    if (cobaltService.isConfigured() && remaining() >= 8_000) {
      const own = await this.tryOwnInstanceDownload(
        ranked, meta, remaining(), candidateCapMs, signal
      );
      if (own) return own;
      if (signal?.aborted) return null;
    }
    return this.tryMirrorDownload(ranked, meta, remaining, signal);
  }

  /** Áudio da faixa pelo espelho público, candidato a candidato. */
  private async tryMirrorDownload(
    ranked: SpotifyCandidate[],
    meta: MediaMetadata,
    remaining: () => number,
    signal?: AbortSignal
  ): Promise<SpotifyDownload | null> {
    if (remaining() < 8_000 || !youtubeMirrorCircuit.allow()) return null;
    for (const candidate of ranked.slice(0, 2)) {
      if (signal?.aborted) {
        youtubeMirrorCircuit.releaseProbe();
        return null;
      }
      const left = remaining();
      if (left < 8_000) break;
      try {
        // Sem teto curto por candidato: o espelho é a última saída
        // e o download dele é lento; o orçamento restante é o teto.
        const produced = await this.downloadCandidateViaMirror(
          candidate.videoId,
          left,
          signal
        );
        youtubeMirrorCircuit.recordSuccess();
        const stored = await storageService.registerLocalFile(
          produced.path,
          'audio',
          produced.extension
        );
        return { stored, metadata: meta };
      } catch (error) {
        if (signal?.aborted) {
          youtubeMirrorCircuit.releaseProbe();
          return null;
        }
        Logger.warning(
          `Alternativa de áudio falhou (${error instanceof Error ? error.message.slice(0, 120) : 'erro desconhecido'}).`,
          'Spotify'
        );
      }
    }
    youtubeMirrorCircuit.recordFailure();
    return null;
  }

  /**
   * Áudio da faixa pela rota do provedor contratado. O arquivo é
   * entregue como veio quando já é MP3: recodificar sempre gastava
   * o prazo no servidor hospedado mesmo com o download concluído.
   * A rota recebe o orçamento restante de verdade; falhando rápido
   * ou travando sem entregar bytes, o restante vai para as outras
   * alternativas. Só falha da rota fecha o disjuntor.
   */
  private async tryProviderDownload(
    ranked: SpotifyCandidate[],
    meta: MediaMetadata,
    budgetMs: number,
    candidateCapMs: number,
    signal?: AbortSignal
  ): Promise<SpotifyDownload | null> {
    if (!providerMediaCircuit.allow()) {
      Logger.warning(
        'Rota alternativa principal de mídia pulada para o áudio: causa=disjuntor_aberto.',
        'Spotify'
      );
      return null;
    }
    const deadline = Date.now() + budgetMs;
    let routeFailed = false;
    for (const candidate of ranked.slice(0, 2)) {
      if (signal?.aborted) {
        providerMediaCircuit.releaseProbe();
        return null;
      }
      const left = deadline - Date.now();
      if (left < 8_000) break;
      const capMs = left;
      const controller = new AbortController();
      const onAbort = () => controller.abort();
      if (signal?.aborted) controller.abort();
      else signal?.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => controller.abort(), capMs);
      timer.unref?.();
      const inputPath = join(getTempDir(), `spotify-provider-${randomUUID()}.mp3`);
      const outputPath = join(getTempDir(), `spotify-provider-${randomUUID()}-out.mp3`);
      let downloaded = false;
      try {
        await devWorldBRService.downloadYoutubeMediaToFile(
          `https://www.youtube.com/watch?v=${candidate.videoId}`,
          'audio',
          inputPath,
          { signal: controller.signal, timeoutMs: capMs, maxBytes: 100 * 1024 * 1024 }
        );
        downloaded = true;
        if (!statSync(inputPath).size) {
          throw new WarningError('O áudio baixado veio vazio.', 502);
        }
        const probe = await probeMediaFile(inputPath);
        if (!probe || !probe.durationSeconds || !probe.hasAudio) {
          throw new WarningError('O áudio baixado veio vazio.', 502);
        }
        let finalPath = inputPath;
        if (!audioAlreadyMp3(probe)) {
          await this.convertToMp3(inputPath, outputPath, controller.signal);
          finalPath = outputPath;
        }
        providerMediaCircuit.recordSuccess();
        const stored = await storageService.registerLocalFile(finalPath, 'audio', 'mp3');
        return { stored, metadata: meta };
      } catch (error) {
        try { rmSync(outputPath, { force: true }); } catch { /* temporário */ }
        if (signal?.aborted) {
          providerMediaCircuit.releaseProbe();
          return null;
        }
        if (!downloaded && isProviderRouteFailure(error)) routeFailed = true;
        Logger.warning(
          `Rota alternativa principal não entregou o áudio (${error instanceof Error ? error.message.slice(0, 120) : 'erro desconhecido'}).`,
          'Spotify'
        );
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        try { rmSync(inputPath, { force: true }); } catch { /* temporário */ }
      }
    }
    if (routeFailed) providerMediaCircuit.recordFailure();
    else providerMediaCircuit.releaseProbe();
    return null;
  }

  /** Áudio da faixa pela instância própria configurada, já em MP3. */
  private async tryOwnInstanceDownload(
    ranked: SpotifyCandidate[],
    meta: MediaMetadata,
    budgetMs: number,
    candidateCapMs: number,
    signal?: AbortSignal
  ): Promise<SpotifyDownload | null> {
    if (!ownInstanceCircuit.allow()) return null;
    const deadline = Date.now() + budgetMs;
    for (const candidate of ranked.slice(0, 2)) {
      if (signal?.aborted) {
        ownInstanceCircuit.releaseProbe();
        return null;
      }
      const left = deadline - Date.now();
      if (left < 8_000) break;
      const capMs = Math.min(left, candidateCapMs);
      const controller = new AbortController();
      const onAbort = () => controller.abort();
      if (signal?.aborted) controller.abort();
      else signal?.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => controller.abort(), capMs);
      timer.unref?.();
      const outputPath = join(getTempDir(), `spotify-own-${randomUUID()}.mp3`);
      try {
        const result = await cobaltService.resolve(
          `https://www.youtube.com/watch?v=${candidate.videoId}`,
          {
            downloadMode: 'audio',
            audioFormat: 'mp3',
            timeoutMs: Math.min(10_000, capMs),
            signal: controller.signal
          }
        );
        const directUrl = result.status === 'picker'
          ? result.picker.find(item => item.type === 'audio')?.url
          : result.url;
        if (!directUrl) throw new WarningError('Não foi possível baixar este áudio agora.', 502);
        await this.downloadUrlToFile(directUrl, outputPath, controller.signal);
        if (!statSync(outputPath).size) {
          throw new WarningError('O áudio baixado veio vazio.', 502);
        }
        ownInstanceCircuit.recordSuccess();
        const stored = await storageService.registerLocalFile(outputPath, 'audio', 'mp3');
        return { stored, metadata: meta };
      } catch (error) {
        try { rmSync(outputPath, { force: true }); } catch { /* temporário */ }
        if (signal?.aborted) {
          ownInstanceCircuit.releaseProbe();
          return null;
        }
        Logger.warning(
          `Instância própria não entregou o áudio (${error instanceof Error ? error.message.slice(0, 120) : 'erro desconhecido'}).`,
          'Spotify'
        );
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      }
    }
    ownInstanceCircuit.recordFailure();
    return null;
  }

  /** Baixa uma URL de mídia para arquivo, com limite de bytes reais. */
  private async downloadUrlToFile(url: string, filePath: string, signal: AbortSignal): Promise<void> {
    const response = await fetchSafeUrl(url, {
      headers: { Accept: '*/*' },
      signal
    });
    if (!response.ok || !response.body) {
      throw new WarningError('Não foi possível baixar este áudio agora. Tente novamente.', 502);
    }
    const maxBytes = 100 * 1024 * 1024;
    const declared = Number(response.headers.get('content-length') || 0);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body.cancel().catch(() => undefined);
      throw new WarningError('O áudio excede o limite permitido.', 400);
    }
    const reader = response.body.getReader();
    const stream = createWriteStream(filePath);
    let written = 0;
    try {
      for (;;) {
        // Fluxo parado por 12s é download morto: aborta e devolve o
        // orçamento para o próximo candidato ou saída.
        let stallTimer: ReturnType<typeof setTimeout> | undefined;
        const chunk = await Promise.race([
          reader.read(),
          new Promise<never>((_resolve, reject) => {
            stallTimer = setTimeout(
              () => reject(new WarningError('Não foi possível baixar este áudio agora. Tente novamente.', 504)),
              12_000
            );
            stallTimer.unref?.();
          })
        ]).finally(() => { if (stallTimer) clearTimeout(stallTimer); })
          .catch(async error => {
            await reader.cancel().catch(() => undefined);
            throw error;
          });
        const { done, value } = chunk;
        if (done) break;
        written += value.byteLength;
        if (written > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new WarningError('O áudio excede o limite permitido.', 400);
        }
        if (!stream.write(value)) {
          await new Promise<void>(resolve => stream.once('drain', resolve));
        }
      }
    } finally {
      stream.end();
    }
    if (written === 0) throw new WarningError('O áudio baixado veio vazio.', 502);
  }

  private async downloadCandidateViaMirror(
    videoId: string,
    budgetMs: number,
    signal?: AbortSignal
  ): Promise<{ path: string; extension: 'mp3' }> {
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    if (signal?.aborted) controller.abort();
    else signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), Math.max(3_000, budgetMs));
    timer.unref?.();
    const tag = randomUUID();
    const inputPath = join(getTempDir(), `spotify-mirror-${tag}.m4a`);
    const outputPath = join(getTempDir(), `spotify-mirror-${tag}.mp3`);
    try {
      const streams = await invidiousService.getStreams(videoId, controller.signal, {
        audioOnly: true
      });
      await this.downloadUrlToFile(streams.audioUrl, inputPath, controller.signal);
      await this.convertToMp3(inputPath, outputPath, controller.signal);
      return { path: outputPath, extension: 'mp3' };
    } catch (error) {
      try { rmSync(outputPath, { force: true }); } catch { /* temporário */ }
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      try { rmSync(inputPath, { force: true }); } catch { /* temporário */ }
    }
  }

  private async convertToMp3(
    inputPath: string,
    outputPath: string,
    signal: AbortSignal
  ): Promise<void> {
    return runHeavyWork(2, () => this.convertToMp3Internal(inputPath, outputPath, signal));
  }

  private async convertToMp3Internal(
    inputPath: string,
    outputPath: string,
    signal: AbortSignal
  ): Promise<void> {
    const ffmpeg = Bun.which('ffmpeg');
    if (!ffmpeg) throw new DangerError('Não foi possível baixar este áudio agora. Tente novamente mais tarde.', 502);
    const proc = Bun.spawn(
      lowPriorityArgv([
        ffmpeg, '-y', '-nostdin', '-hide_banner', '-loglevel', 'error', '-threads', String(childThreadCount()),
        '-protocol_whitelist', 'file',
        '-i', inputPath, '-vn', '-c:a', 'libmp3lame', '-b:a', '192k',
        '-compression_level', '9', outputPath
      ]),
      { stdout: 'ignore', stderr: 'ignore', env: childProcessEnv() }
    );
    const onAbort = () => { try { proc.kill(); } catch { /* já encerrado */ } };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    const exitCode = await proc.exited;
    signal.removeEventListener('abort', onAbort);
    if (signal.aborted) throw new Error('Operação cancelada.');
    if (exitCode !== 0) throw new WarningError('Não foi possível converter o áudio.', 502);
  }

  private async downloadCandidate(
    candidate: SpotifyCandidate,
    deadlineMs: number,
    signal?: AbortSignal
  ): Promise<{ path: string; extension: 'm4a' | 'mp3' }> {
    const videoUrl = `https://www.youtube.com/watch?v=${candidate.videoId}`;
    // Entrega o arquivo baixado, não por referência: a origem estrangula
    // a entrega direta e o arquivo chegava truncado. Baixar aqui
    // garante o áudio íntegro.
    const tmpBase = join(getTempDir(), `spotify-${randomUUID()}`);
    return ytDlpService.downloadAudioBest(videoUrl, tmpBase, { deadlineMs, signal });
  }

  /** Metadados da faixa pela página de incorporação pública + oEmbed (em paralelo). */
  async fetchTrackMetadata(trackId: string): Promise<{
    title?: string;
    artist?: string;
    duration?: number;
    thumbnail?: string;
  }> {
    const [embed, oembed] = await Promise.all([
      this.fetchEmbedMetadata(trackId),
      this.fetchOembedMetadata(trackId)
    ]);
    return {
      title: embed.title || oembed.title,
      artist: embed.artist,
      duration: embed.duration,
      thumbnail: oembed.thumbnail
    };
  }

  private async fetchEmbedMetadata(trackId: string): Promise<{
    title?: string;
    artist?: string;
    duration?: number;
  }> {
    try {
      const response = await fetch(`https://open.spotify.com/embed/track/${trackId}`, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
        },
        redirect: 'manual',
        signal: AbortSignal.timeout(10_000)
      });
      if (response.ok) {
        return parseEmbedMetadata(await readTextWithLimit(response, MAX_EMBED_BYTES));
      }
    } catch {
      Logger.warning('Página de incorporação do Spotify falhou.', 'Spotify');
    }
    return {};
  }

  private async fetchOembedMetadata(trackId: string): Promise<{
    title?: string;
    thumbnail?: string;
  }> {
    try {
      const response = await fetch(
        `https://open.spotify.com/oembed?url=${encodeURIComponent(`https://open.spotify.com/track/${trackId}`)}`,
        { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(10_000) }
      );
      if (response.ok) {
        const data = await readJsonWithLimit(response, 256 * 1024) as Record<string, unknown>;
        return {
          title: typeof data.title === 'string' ? data.title : undefined,
          thumbnail: typeof data.thumbnail_url === 'string' ? data.thumbnail_url : undefined
        };
      }
    } catch {
      Logger.warning('oEmbed do Spotify falhou.', 'Spotify');
    }
    return {};
  }
}

export const spotifyService = new SpotifyService();
