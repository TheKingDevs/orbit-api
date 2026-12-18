import { DangerError, NotFoundError } from '@errors/index';
import { authMiddleware } from '@middlewares/authMiddleware';
import { storageService } from '@services/storage.service';
import { mediaFetchTimeoutMs } from '@utils/timeout.util';
import { fetchSafeUrl } from '@utils/urlSecurity.util';
import { Logger } from '@utils/logger';

function parseRange(range: string, size: number): { start: number; end: number } | undefined {
  const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());

  if (!match) return undefined;

  let start = match[1] ? Number(match[1]) : undefined;
  let end = match[2] ? Number(match[2]) : undefined;

  if (start === undefined && end === undefined) return undefined;

  if (start === undefined) {
    const suffixLength = end as number;
    start = Math.max(0, size - suffixLength);
    end = size - 1;
  } else {
    end = end === undefined ? size - 1 : Math.min(end, size - 1);
  }

  if (start < 0 || start > end || start >= size) return undefined;

  return { start, end };
}

/** Corta o fluxo assim que o total entregue passar do teto. */
export function capStreamBytes(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
  stallTimeoutMs: number = 30_000
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let total = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      // Sem teto de tempo total: arquivo grande em conexão lenta
      // precisa terminar. Só a origem parada (sem entregar nada
      // por muito tempo) corta a entrega.
      let stallTimer: ReturnType<typeof setTimeout> | undefined;
      const stalled = new Promise<never>((_, reject) => {
        stallTimer = setTimeout(
          () => reject(new Error('A origem da mídia parou de responder.')),
          stallTimeoutMs
        );
        stallTimer.unref?.();
      });
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await Promise.race([reader.read(), stalled]);
      } catch (error) {
        await reader.cancel().catch(() => undefined);
        controller.error(error);
        return;
      } finally {
        if (stallTimer) clearTimeout(stallTimer);
      }
      const { done, value } = chunk;
      if (done) {
        controller.close();
        return;
      }
      if (!value) return;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        controller.error(new Error('A mídia excede o limite permitido para entrega.'));
        return;
      }
      controller.enqueue(value);
    },
    async cancel() {
      await reader.cancel().catch(() => undefined);
    }
  });
}

export async function storageRoute(req: Request, url: URL): Promise<Response> {
  let filename: string;

  try {
    filename = decodeURIComponent(url.pathname.replace(/^\/storage\//, ''));
  } catch {
    throw new NotFoundError('Arquivo não encontrado.');
  }

  // Link assinado curto (ex.: imageUrl gerada) abre direto, sem
  // header; sem assinatura válida, autenticação como sempre, antes
  // de revelar se o arquivo existe.
  const signed = storageService.verifySigned(
    filename,
    url.searchParams.get('exp'),
    url.searchParams.get('sig')
  );
  if (!signed) authMiddleware(req, undefined, false);

  // Padrão é tocar/mostrar no navegador (player e imagem); o botão
  // de baixar pede download=1 e recebe o arquivo como anexo, mesmo
  // entre origens, onde o atributo download do link é ignorado.
  const disposition = url.searchParams.get('download') === '1' ? 'attachment' : 'inline';
  // Nome amigável do anexo (ex.: título da mídia): só letras,
  // números, espaço, ponto, hífen e sublinhado sobrevivem, sem
  // caminho nem quebra de cabeçalho, e a extensão é sempre a do
  // arquivo real — o nome pedido nunca muda o tipo entregue.
  const extension = filename.split('.').pop() ?? '';
  const friendly = (url.searchParams.get('name') ?? '')
    .replace(/[^\p{L}\p{N} ._-]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[. ]+|[. ]+$/g, '')
    .slice(0, 80)
    .trim();
  const downloadName = disposition === 'attachment' && friendly
    ? `${friendly.replace(/\.[a-z0-9]+$/i, '')}.${extension}`
    : filename;
  // Cabeçalho em ASCII com a versão UTF-8 ao lado: título com
  // acento chega certo e nenhum caractere quebra o cabeçalho.
  const asciiName = downloadName
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\x20-\x7e]/g, '_')
    .replace(/"/g, '');
  const downloadDisposition = `${disposition}; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(downloadName)}`;

  const filePath = storageService.resolveFile(filename);

  if (!filePath) {
    throw new NotFoundError('Arquivo não encontrado.');
  }

  // Arquivo local primeiro: referência remota e arquivo local são
  // exclusivos por construção, e a maioria das entregas é local —
  // não faz sentido ler a referência em disco antes de servir.
  const localFile = Bun.file(filePath);
  const hasLocal = await localFile.exists();
  const remote = hasLocal ? undefined : await storageService.resolveRemote(filename);
  if (remote) {
    const range = req.headers.get('range');
    // O limite de tempo vale até a origem responder (cabeçalhos),
    // não para o corpo inteiro: com o sinal cobrindo a entrega, um
    // vídeo grande em conexão lenta era cortado no meio aos 10s.
    const headersController = new AbortController();
    const headersTimer = setTimeout(() => headersController.abort(), mediaFetchTimeoutMs());
    headersTimer.unref?.();
    const upstream = await fetchSafeUrl(remote.url, {
      method: req.method === 'HEAD' ? 'HEAD' : 'GET',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        Accept: '*/*',
        ...(remote.provider === 'tikwm' ? {
          Referer: 'https://www.tikwm.com/',
          Origin: 'https://www.tikwm.com'
        } : {}),
        ...(range ? { Range: range } : {})
      },
      signal: headersController.signal
    }).catch((error: unknown) => {
      // Registra a causa real (ex.: origem rejeitada na validação de URL)
      // sem vazar detalhes internos na resposta: a mensagem ao usuário
      // continua genérica.
      Logger.warning(
        `Entrega de mídia remota falhou: ${error instanceof Error ? error.message : 'erro desconhecido'}`,
        'Storage'
      );
      return null;
    }).finally(() => clearTimeout(headersTimer));

    if (!upstream) throw new DangerError('Não foi possível acessar a origem da mídia. Tente novamente.', 502);

    // Teto de bytes da entrega por referência: sem ele, uma origem
    // remota gigante (ou um Range abusivo) vira consumo de banda sem
    // limite a cada acesso autenticado.
    const maxRemoteBytes = remote.mediaType === 'image' || remote.mediaType === 'gif'
      ? 20 * 1024 * 1024
      : 200 * 1024 * 1024;
    const declaredLength = Number(upstream.headers.get('content-length') || 0);
    if (Number.isFinite(declaredLength) && declaredLength > maxRemoteBytes) {
      await upstream.body?.cancel().catch(() => undefined);
      throw new DangerError('A mídia excede o limite permitido para entrega.', 502);
    }
    if (!upstream.ok && upstream.status !== 206 && upstream.status !== 416) {
      throw new DangerError(`A origem da mídia respondeu com HTTP ${upstream.status}.`, 502);
    }

    const headers = new Headers({
      // Tipo forçado pela extensão validada: a origem não decide o
      // Content-Type, senão mídia remota viraria HTML na nossa origem.
      'Content-Type': storageService.getContentType(filename),
      'Content-Disposition': downloadDisposition,
      'Cache-Control': 'private, no-store',
      'Accept-Ranges': upstream.headers.get('accept-ranges') || 'bytes'
    });
    for (const name of ['content-length', 'content-range', 'etag', 'last-modified']) {
      const value = upstream.headers.get(name);
      if (value) headers.set(name, value);
    }
    // Origem sem Content-Length (resposta em pedaços): pergunta o
    // total com um pedido de 1 byte e entrega o tamanho real, para
    // o cliente mostrar progresso e conferir o arquivo.
    if (!headers.has('content-length') && !range && upstream.status === 200) {
      const total = await probeRemoteTotal(remote.url).catch(() => undefined);
      if (total) headers.set('content-length', String(total));
    }

    return new Response(
      req.method === 'HEAD' || !upstream.body ? null : capStreamBytes(upstream.body, maxRemoteBytes),
      {
        status: upstream.status,
        headers
      }
    );
  }

  const file = localFile;

  if (!hasLocal) {
    throw new NotFoundError('Arquivo não encontrado ou expirado.');
  }

  const size = file.size;
  // Nome imutável (gerado por arquivo): se o cliente já tem esta
  // versão, responde 304 sem transferir o corpo de novo. A
  // autenticação acima continua obrigatória em toda entrega.
  const etag = `"${size}-${file.lastModified}"`;
  if (!req.headers.get('range') && req.headers.get('if-none-match') === etag) {
    return new Response(null, {
      status: 304,
      headers: {
        'ETag': etag,
        'Cache-Control': 'private, no-store',
        'Content-Type': storageService.getContentType(filename)
      }
    });
  }
  const contentType = storageService.getContentType(filename);
  const headers: Record<string, string> = {
    'Content-Type': contentType,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, no-store',
    'ETag': etag,
    'Content-Disposition': downloadDisposition
  };

  const rangeHeader = req.headers.get('range');

  if (rangeHeader) {
    const range = parseRange(rangeHeader, size);

    if (!range) {
      return new Response(null, {
        status: 416,
        headers: {
          ...headers,
          'Content-Range': `bytes */${size}`
        }
      });
    }

    const { start, end } = range;
    const body = req.method === 'HEAD' ? null : file.slice(start, end + 1);

    return new Response(body, {
      status: 206,
      headers: {
        ...headers,
        'Content-Length': String(end - start + 1),
        'Content-Range': `bytes ${start}-${end}/${size}`
      }
    });
  }

  return new Response(req.method === 'HEAD' ? null : file, {
    headers: {
      ...headers,
      'Content-Length': String(size)
    }
  });
}

async function probeRemoteTotal(url: string): Promise<number | undefined> {
  const probe = await fetchSafeUrl(url, {
    method: 'GET',
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      Accept: '*/*',
      Range: 'bytes=0-0'
    },
    signal: AbortSignal.timeout(5_000)
  });
  await probe.body?.cancel().catch(() => undefined);
  const contentRange = probe.headers.get('content-range');
  const total = contentRange ? Number(contentRange.split('/')[1]) : NaN;
  if (Number.isFinite(total) && total > 0) return total;
  const length = Number(probe.headers.get('content-length') || 0);
  return probe.status === 200 && length > 0 ? length : undefined;
}
