import { afterEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { createCanvas } from '@napi-rs/canvas';
import { InFlightDedupe, TtlCache } from '@utils/ttlCache.util';
import { imageDimensions } from '@utils/imageDims.util';
import { askTextAi, resetTextAiStateForTests } from '@services/textAi.service';
import { SummarizationService } from '@services/summarization.service';
import { clearYoutubeSearchCache, youtubeSearchDirect } from '@services/youtube.service';
import { toGifRoute } from '@routes/api/utility/to-gif';
import { getJobRoute, submitJobRoute } from '@routes/api/jobs';
import { jobQueue } from '@services/jobQueue.service';
import { db, getDayKey, getMonthKey } from '@utils/db.util';
import type { User } from '@models/User';

const originalFetch = globalThis.fetch;
const ENV_KEYS = [
  'OPENROUTER_APIKEY', 'OPENROUTER_API_KEY',
  'TEXT_AI_HEDGE_MS', 'TEXT_AI_RESERVE_AFTER_MS', 'TEXT_AI_TIMEOUT_MS'
] as const;
const originalEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));

afterEach(() => {
  globalThis.fetch = originalFetch;
  resetTextAiStateForTests();
  clearYoutubeSearchCache();
  jobQueue.resetForTests();
  for (const key of ENV_KEYS) {
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
  }
});

function makeUser(): { apiKey: string; userAgent: string } {
  const id = `perf-test-${randomUUID()}`;
  const key = `orb_${randomUUID().replace(/-/g, '')}`;
  const user: User = {
    id,
    email: `${id}@example.test`,
    apiKey: key,
    token: key,
    plan: 'gold',
    role: 'public',
    dailyRequests: 0,
    lastResetDate: getDayKey(),
    monthlyRequests: 0,
    lastMonthlyResetMonth: getMonthKey(),
    violationCount: 0
  };
  void db.addUser(user);
  return { apiKey: key, userAgent: `perf-test/${randomUUID()}` };
}

describe('cache com teto de bytes e dedupe', () => {
  test('evicção respeita bytes, não só número de entradas', () => {
    const cache = new TtlCache<Buffer>(60_000, 100, 100, buffer => buffer.length);
    cache.set('a', Buffer.alloc(60));
    cache.set('b', Buffer.alloc(60));
    expect(cache.get('a')).toBeUndefined();
    expect(cache.get('b')?.length).toBe(60);
    expect(cache.byteSize).toBeLessThanOrEqual(100);
    cache.set('grande', Buffer.alloc(101));
    expect(cache.get('grande')).toBeUndefined();
  });

  test('pedidos idênticos simultâneos executam uma vez só', async () => {
    const dedupe = new InFlightDedupe<number>();
    let runs = 0;
    const task = async () => {
      runs += 1;
      await new Promise(resolve => setTimeout(resolve, 30));
      return 42;
    };
    const [a, b, c] = await Promise.all([
      dedupe.run('k', task),
      dedupe.run('k', task),
      dedupe.run('outra', task)
    ]);
    expect([a, b, c]).toEqual([42, 42, 42]);
    expect(runs).toBe(2);
    // Depois de terminar, a chave está livre para executar de novo.
    await dedupe.run('k', task);
    expect(runs).toBe(3);
  });
});

describe('dimensões pelo cabeçalho', () => {
  test('PNG, JPEG e WebP gerados localmente', () => {
    const canvas = createCanvas(320, 200);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#336699';
    ctx.fillRect(0, 0, 320, 200);
    expect(imageDimensions(canvas.toBuffer('image/png'))).toEqual({ width: 320, height: 200 });
    expect(imageDimensions(canvas.toBuffer('image/jpeg'))).toEqual({ width: 320, height: 200 });
    expect(imageDimensions(canvas.toBuffer('image/webp'))).toEqual({ width: 320, height: 200 });
    expect(imageDimensions(new Uint8Array(Buffer.from('não é imagem')))).toBeUndefined();
  });
});

function chatResponse(content: string): Response {
  return Response.json({ choices: [{ message: { content } }] });
}

describe('IA de texto com hedge', () => {
  test('modelo lento não segura: o próximo entra em paralelo e responde', async () => {
    process.env.OPENROUTER_APIKEY = 'chave-teste-reserva';
    process.env.TEXT_AI_HEDGE_MS = '50';
    process.env.TEXT_AI_RESERVE_AFTER_MS = '5000';
    const models: string[] = [];
    globalThis.fetch = (async (_url: string | URL, init?: RequestInit) => {
      const model = JSON.parse(String(init?.body)).model as string;
      models.push(model);
      if (model === 'Olala-v1.0-mini-7A1B') {
        await new Promise(resolve => setTimeout(resolve, 500));
        return chatResponse('lenta');
      }
      return chatResponse('rápida');
    }) as unknown as typeof fetch;

    const started = performance.now();
    const result = await askTextAi('pergunta de teste hedge');
    expect(result).toBe('rápida');
    expect(performance.now() - started).toBeLessThan(400);
    // Fontes seguintes não foram chamadas: hedge é só entre modelos.
    expect(models).not.toContain('openai-fast');
    expect(models).not.toContain('openrouter/free');
  });

  test('reserva entra na cauda longa e vence as fontes travadas', async () => {
    process.env.OPENROUTER_APIKEY = 'chave-teste-reserva';
    process.env.TEXT_AI_HEDGE_MS = '50';
    process.env.TEXT_AI_RESERVE_AFTER_MS = '80';
    globalThis.fetch = (async (_url: string | URL, init?: RequestInit) => {
      const model = JSON.parse(String(init?.body)).model as string;
      if (model === 'openrouter/free') return chatResponse('da reserva');
      await new Promise(resolve => setTimeout(resolve, 600));
      return chatResponse('tarde demais');
    }) as unknown as typeof fetch;

    const started = performance.now();
    const result = await askTextAi('pergunta de teste reserva');
    expect(result).toBe('da reserva');
    expect(performance.now() - started).toBeLessThan(450);
  });

  test('resumo de 9 mil caracteres é uma chamada só, sem chave', async () => {
    delete process.env.OPENROUTER_APIKEY;
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return chatResponse('A cidade decidiu modernizar o ponto de embarque das balsas, com nova cobertura, bilheteria reorganizada e acesso mais simples para quem chega de ônibus ou a pé. Os vendedores do mercado perceberam sábados e domingos bem mais cheios, com filas nas bancas de peixe, frutas e artesanato durante quase toda a manhã. Os moradores acompanham as obras com expectativa, porque o entorno também ganhará iluminação, bancos e ciclovia contínua. O ajardinamento da beira-mar tem entrega prevista para junho de 2028, fechando o conjunto de melhorias anunciado para a orla.');
    }) as unknown as typeof fetch;

    const text = (
      'A prefeitura anunciou a reforma do terminal de balsas da cidade. '.repeat(50) +
      'Os comerciantes do mercado relatam movimento maior aos fins de semana. '.repeat(50) +
      'A obra de paisagismo da orla deve terminar em junho de 2028. '.repeat(50)
    ).slice(0, 9000);
    const summary = await SummarizationService.summarize(text, {
      language: 'pt',
      style: 'paragraph',
      length: 'medium'
    } as never);
    expect(summary).toContain('junho de 2028');
    expect(calls).toBe(1);
  });
});

const VIDEO_RENDERER = {
  videoRenderer: {
    videoId: 'abc12345678',
    title: { runs: [{ text: 'Vídeo leve' }] },
    lengthText: { simpleText: '3:21' },
    viewCountText: { simpleText: '1 mil visualizações' },
    ownerText: { runs: [{ text: 'Canal' }] },
    thumbnail: { thumbnails: [{ url: 'https://i.ytimg.com/vi/abc12345678/hqdefault.jpg' }] }
  }
};

describe('busca de vídeo pelo caminho leve', () => {
  test('uma consulta JSON resolve, sem baixar a página', async () => {
    let calls = 0;
    globalThis.fetch = (async (url: string | URL) => {
      calls += 1;
      expect(String(url)).toContain('/youtubei/v1/search');
      return Response.json({ contents: { section: { contents: [VIDEO_RENDERER] } } });
    }) as unknown as typeof fetch;

    const res = await youtubeSearchDirect('consulta leve unica');
    expect(res.total).toBe(1);
    expect(res.data[0].titulo).toBe('Vídeo leve');
    expect(calls).toBe(1);

    // Repetição vem do cache, sem nova consulta.
    const again = await youtubeSearchDirect('consulta leve unica');
    expect(again.total).toBe(1);
    expect(calls).toBe(1);
  });

  test('caminho leve falhando cai para a página de resultados', async () => {
    const html = `<script>var ytInitialData = ${JSON.stringify({ contents: [VIDEO_RENDERER] })};</script>`;
    let calls = 0;
    globalThis.fetch = (async (url: string | URL) => {
      calls += 1;
      if (String(url).includes('/youtubei/')) return new Response('erro', { status: 500 });
      return new Response(html, { headers: { 'content-type': 'text/html' } });
    }) as unknown as typeof fetch;

    const res = await youtubeSearchDirect('consulta com reserva');
    expect(res.total).toBe(1);
    expect(calls).toBe(2);
  });
});

// WebP animado de 3 quadros 64x64, 150ms por quadro.
const ANIMATED_WEBP_BASE64 =
  'UklGRhIFAABXRUJQVlA4WAoAAAACAAAAPwAAPwAAQU5JTQYAAAAAAAAAAABBTk1G3AEAAAAAAAAAAD8AAD8AAJYAAAJWUDggxAEAAFALAJ0BKkAAQAA+bTSVRyQjIiEsFVgAgA2JYizAPhLQgOMA0OHW+q8XRkB4jHTA8wG3HdYBz4vsb/s76RhSz/FZqAdCvMma4w2wgm9At6YkKJhGpZulFIj5/Q3aTUJscrwEAAD+/cDxf2ybP9smz/bIUP6c4o85V7/HL3z79LncZC6/jUaHXcvfdvWGy2C8pkOcKBCqglfzrfffxvQcyWE6/v5Plte+H+0k6cQZlY3vP3NP+pvuFg3x2PK/NYl43RYiUK5z+aQJSKQcODRm5efVlTcamcUoiXP4wLfoSj0vRy6zZNATR3rtb3gfpFiADf6XSI//v/fJt//qP96xlkEC+nsFqH1ov5VWvJlgIyFkjSy1x1i7Nripf5NJK4UB0CzSpdp6qvHH/xj4U/89/n9Gd1t/+ddSB//3pnwXcrNA9iaIrboSfdWLVsxhRvg0HO76+9XR+ISx/j/mpQeiu8GxQly94zep9diak43JACiXQRv4dW5FyUx6ExzYd/jA2f6i/YjX4eWG5emLU079kCS0XNoSJX/9LmUfE7mZFrKyU3uY5fvJ9lep0eute7q3zRL4eieO9LbYKZ1FBiw0MRe+sQAAQU5NRpABAAAEAAAKAAAoAAAYAACWAAAAVlA4IHgBAACUCgCdASopABkAPmUoj0WDVIAAAMiWhIgH9AfAA3ZvIE8A9AH6gC2Ef4B+W+cEoL8A4hRhHQPxV/ADnDNAuwH4AYoEwAUgBvD5KXfGN7EPBtCv8+38ryHwJdzu5xAA/v6JJNMH/8jT/5Gn/gw4D/Br/4kn71gVMf//gOqtf+NTO3XHzIcTnSg3aznRxh3SsTIZTeSXtxAE4M1Kw/xRFrfCw1guCV9y6SMLfS3Kvj27H9y6SOb6pa9krePxO2Wm16fcRn/6kn+Z8p4ke61c4mej44xl7uVmd1fXLK6IqhU59Sjee3CXD++xZTDPRB6OQkRYz8VLuOF9ZRCOuYh+VvGmdYj+06R1mF8pdYUtW9Xyr03TuYJkelyBgg2krfZaUVWPDdiBl9Mi7DWKyn/yFb/90z/96Z/9rFjfU/xLdBvFKRXF+YO0YG4nP7+WuGmdt/P+7eX8KfPV/dtWf+dO/n8UWAwlCuE1yuY8fEcZUmONH+Je+JDPxsAAQU5NRmoBAAAMAAAKAAAnAAAYAACWAAAAVlA4IFIBAADUCACdASooABkAPmUoj0WDVIAAAMiWYAgYUQnqH4u8IFyAYTPZAIQb/ZX0gM0AmECrY/L/sAfp3vjvA2ltX+u6YAjm5+25gL6qsSkUKuxAAP7+iU+1/v8eC/3y+70vn8FwxLPLAEmtZTwYKSyt9uPBBfrZfgM27IygO5Z//+o09R4PwLQ/9NHjhFvJssmxKZf2sAPWsHXf8m9LsHwNtavfvf/8SuL9j6ii/oU2PpIOU6MWVvTp4saE8pWe0g/ZaotswuH2pD/sP9AD3RfXFZaAFI7xDa0ExqTe98Dq1kLvk98WWvXkxMLCx+EIegNKfSGaBrUEm5v+om6Gf/s4mTU5Kyym17Hl+f/yKwIjYFxjrFX/2AbK986WZ80XA/qie+QXYxR2c6iHJSrAX2xg36b0My1U0Btfj6Lf+UOb+jzjT23/wa/4OPFklSNEp1Prs5QAAA==';

describe('converter para GIF', () => {
  test('WebP animado vira GIF íntegro com dimensões e quadros, e repetição usa cache', async () => {
    const { apiKey, userAgent } = makeUser();
    const bytes = Buffer.from(ANIMATED_WEBP_BASE64, 'base64');
    const makeRequest = () => {
      const form = new FormData();
      form.append('file', new Blob([new Uint8Array(bytes)], { type: 'image/webp' }), 'anim.webp');
      return new Request('http://localhost:3101/api/utility/to-gif', {
        method: 'POST',
        headers: { 'x-apikey': apiKey, 'user-agent': userAgent },
        body: form
      });
    };

    const first = await toGifRoute(makeRequest(), new URL('http://localhost:3101/api/utility/to-gif'));
    expect(first.status).toBe(200);
    const gif = new Uint8Array(await first.arrayBuffer());
    expect(String.fromCharCode(...gif.subarray(0, 6))).toMatch(/^GIF8[79]a$/);
    const view = new DataView(gif.buffer, gif.byteOffset);
    expect(view.getUint16(6, true)).toBe(64);
    expect(view.getUint16(8, true)).toBe(64);
    // Extensões de controle gráfico = quadros da animação.
    let frames = 0;
    for (let i = 0; i + 1 < gif.length; i += 1) {
      if (gif[i] === 0x21 && gif[i + 1] === 0xf9) frames += 1;
    }
    expect(frames).toBeGreaterThanOrEqual(3);

    const started = performance.now();
    const second = await toGifRoute(makeRequest(), new URL('http://localhost:3101/api/utility/to-gif'));
    expect(second.status).toBe(200);
    expect(performance.now() - started).toBeLessThan(1_000);
    const gif2 = new Uint8Array(await second.arrayBuffer());
    expect(gif2.length).toBe(gif.length);
  });
});

describe('trabalho de transcrição', () => {
  test('submit multipart devolve 202 na hora e o resultado chega na consulta', async () => {
    const { apiKey, userAgent } = makeUser();
    const audio = readFileSync(join(import.meta.dir, 'fixtures', 'test-audio.mp3'));
    const form = new FormData();
    form.append('type', 'transcription');
    form.append('file', new Blob([new Uint8Array(audio)], { type: 'audio/mpeg' }), 'audio.mp3');
    const req = new Request('http://localhost:3101/api/jobs', {
      method: 'POST',
      headers: { 'x-apikey': apiKey, 'user-agent': userAgent },
      body: form
    });

    const started = performance.now();
    const response = await submitJobRoute(req);
    expect(response.status).toBe(202);
    expect(performance.now() - started).toBeLessThan(3_000);
    const created = (await response.json()) as { job: { id: string; type: string; status: string } };
    expect(created.job.type).toBe('transcription');
    expect(['queued', 'running']).toContain(created.job.status);

    let job: Record<string, unknown> = {};
    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline) {
      const poll = await getJobRoute(
        new Request(`http://localhost:3101/api/jobs/${created.job.id}`, {
          headers: { 'x-apikey': apiKey, 'user-agent': userAgent }
        }),
        new URL(`http://localhost:3101/api/jobs/${created.job.id}`)
      );
      job = ((await poll.json()) as { job: Record<string, unknown> }).job;
      if (job.status === 'succeeded' || job.status === 'failed') break;
      await new Promise(resolve => setTimeout(resolve, 800));
    }
    expect(job.status).toBe('succeeded');
    const result = job.result as Record<string, unknown>;
    expect(result.success).toBe(true);
    expect(typeof result.text).toBe('string');
    expect('progress' in job).toBe(false);
  }, 120_000);

  test('type de áudio sem arquivo devolve 422 sem enfileirar', async () => {
    const { apiKey, userAgent } = makeUser();
    const form = new FormData();
    form.append('type', 'transcription');
    const req = new Request('http://localhost:3101/api/jobs', {
      method: 'POST',
      headers: { 'x-apikey': apiKey, 'user-agent': userAgent },
      body: form
    });
    await expect(submitJobRoute(req)).rejects.toMatchObject({ statusCode: 422 });
  });
});
