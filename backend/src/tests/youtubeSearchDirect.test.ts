import { describe, expect, test, beforeEach, afterEach } from 'bun:test';
import { clearYoutubeSearchCache, rememberYoutubeSearch, youtubeSearchDirect } from '@services/youtube.service';

const originalFetch = globalThis.fetch;

const SAMPLE_HTML = `
<html><body><script>
var ytInitialData = {
  "contents": {
    "twoColumnSearchResultsRenderer": {
      "primaryContents": {
        "sectionListRenderer": {
          "contents": [
            {
              "itemSectionRenderer": {
                "contents": [
                  {
                    "videoRenderer": {
                      "videoId": "abc12345678",
                      "title": { "runs": [ { "text": "Test Video" } ] },
                      "descriptionSnippet": { "runs": [ { "text": "A test description" } ] },
                      "lengthText": { "simpleText": "3:21" },
                      "viewCountText": { "simpleText": "1.234.567 visualizações" },
                      "publishedTimeText": { "simpleText": "há 2 dias" },
                      "ownerText": { "runs": [ { "text": "Test Channel", "navigationEndpoint": { "commandMetadata": { "webCommandMetadata": { "url": "/@testchannel" } } } } ] },
                      "thumbnail": { "thumbnails": [ { "url": "https://i.ytimg.com/vi/abc12345678/hqdefault.jpg", "width": 480, "height": 360 } ] }
                    }
                  },
                  {
                    "videoRenderer": {
                      "videoId": "def98765432",
                      "title": { "runs": [ { "text": "Second Video" } ] },
                      "lengthText": { "simpleText": "10:05" },
                      "viewCountText": { "simpleText": "2 mil visualizações" },
                      "publishedTimeText": { "simpleText": "há 1 ano" },
                      "ownerText": { "runs": [ { "text": "Other" } ] },
                      "thumbnail": { "thumbnails": [ { "url": "//i.ytimg.com/vi/def98765432/hqdefault.jpg" } ] }
                    }
                  }
                ]
              }
            }
          ]
        }
      }
    }
  }
};
</script></body></html>
`;

describe('youtubeSearchDirect', () => {
  beforeEach(() => {
    globalThis.fetch = (async () => new Response(SAMPLE_HTML, { status: 200, headers: { 'content-type': 'text/html' } })) as any;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test('v1 enxuta em português, sem listas triplicadas nem campos duplicados', async () => {
    const res = await youtubeSearchDirect('test query');
    expect(res.status).toBe(200);
    expect(res.query).toBe('test query');
    expect(res.total).toBe(2);
    expect(res.data.length).toBe(2);
    expect('resultados' in res).toBe(false);
    expect('results' in res).toBe(false);

    const first = res.data[0];
    expect(first.id).toBe('abc12345678');
    expect(first.tipo).toBe('video');
    expect(first.url).toBe('https://www.youtube.com/watch?v=abc12345678');
    expect(first.titulo).toBe('Test Video');
    expect(first.canal).toBe('Test Channel');
    expect(first.duracao).toBe('3:21');
    expect(first.segundos).toBe(201);
    expect(first.views).toBe(1234567);
    expect(first.publicado).toBe('há 2 dias');
    expect(first.thumbnail).toContain('abc12345678');
    expect('title' in first).toBe(false);
    expect('link' in first).toBe(false);
    expect('imagen' in first).toBe(false);
    expect('autor' in first).toBe(false);
    expect('thumbnails' in first).toBe(false);
  });

  test('v2 enxuta em inglês', async () => {
    const res = await youtubeSearchDirect('test query v2', 20, 'en');
    const first = res.data[0];
    expect(first.type).toBe('video');
    expect(first.title).toBe('Test Video');
    expect(first.channel).toBe('Test Channel');
    expect(first.duration).toBe('3:21');
    expect(first.seconds).toBe(201);
    expect('titulo' in first).toBe(false);
  });

  test('normaliza thumbnail protocol-relative e view count abreviado', async () => {
    const res = await youtubeSearchDirect('test');
    const second = res.data[1];
    expect(second.thumbnail.startsWith('https:')).toBe(true);
    expect(second.views).toBe(2000);
    expect(second.segundos).toBe(605);
  });

  test('query vazia retorna resposta vazia sem fetch externo real', async () => {
    globalThis.fetch = (async () => { throw new Error('should not fetch'); }) as any;
    const res = await youtubeSearchDirect('   ');
    expect(res.total).toBe(0);
    expect(res.data).toEqual([]);
  });
});

describe('youtubeSearchDirect limite e paginação', () => {
  function renderer(id: string) {
    return {
      videoRenderer: {
        videoId: id,
        title: { runs: [{ text: `Vídeo ${id}` }] },
        lengthText: { simpleText: '3:21' },
        viewCountText: { simpleText: '1 mil visualizações' },
        ownerText: { runs: [{ text: 'Canal' }] },
        thumbnail: { thumbnails: [{ url: `https://i.ytimg.com/vi/${id}/hqdefault.jpg` }] }
      }
    };
  }
  function page(ids: string[], continuation?: string) {
    return {
      contents: {
        section: {
          contents: [
            ...ids.map(renderer),
            ...(continuation
              ? [{ continuationItemRenderer: { continuationEndpoint: { continuationCommand: { token: continuation } } } }]
              : [])
          ]
        }
      }
    };
  }
  const ids = (prefix: string, count: number) =>
    Array.from({ length: count }, (_, i) => `${prefix}${String(i).padStart(9, '0')}`);

  /** Fonte falsa paginada: 20 + 19 + 20, com um repetido na 2ª. */
  function mockPagedFetch() {
    const bodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      bodies.push(body);
      if (body.continuation === 'token-pagina-2') {
        return Response.json(page([...ids('b', 19), ids('a', 1)[0]], 'token-pagina-3'));
      }
      if (body.continuation === 'token-pagina-3') {
        return Response.json(page(ids('c', 20)));
      }
      return Response.json(page(ids('a', 20), 'token-pagina-2'));
    }) as unknown as typeof fetch;
    return bodies;
  }

  beforeEach(() => clearYoutubeSearchCache());
  afterEach(() => clearYoutubeSearchCache());

  test('limite 50 pagina até juntar 50, sem repetir vídeo', async () => {
    const bodies = mockPagedFetch();
    const res = await youtubeSearchDirect('termo paginado cinquenta', 50);
    expect(res.total).toBe(50);
    expect(new Set(res.data.map(item => item.id)).size).toBe(50);
    expect(bodies).toHaveLength(3);
    expect(bodies[0].query).toBe('termo paginado cinquenta');
    expect(bodies[1].continuation).toBe('token-pagina-2');
    expect(bodies[2].continuation).toBe('token-pagina-3');
  });

  test('limites 5, 10 e 20 cortam exatos sem paginar à toa', async () => {
    const bodies = mockPagedFetch();
    expect((await youtubeSearchDirect('termo paginado cinco', 5)).total).toBe(5);
    expect(bodies).toHaveLength(1);
    // Cache da primeira página já cobre limites maiores até 20.
    expect((await youtubeSearchDirect('termo paginado cinco', 10)).total).toBe(10);
    expect((await youtubeSearchDirect('termo paginado cinco', 20)).total).toBe(20);
    expect(bodies).toHaveLength(1);
    // Limite 50 retoma da continuação guardada, sem reler a 1ª página.
    const fifty = await youtubeSearchDirect('termo paginado cinco', 50);
    expect(fifty.total).toBe(50);
    expect(bodies).toHaveLength(3);
    expect(bodies[1].continuation).toBe('token-pagina-2');
  });

  test('lista curta da alternativa não prende limite maior', async () => {
    rememberYoutubeSearch('termo alternativa curta', ids('x', 10).map(id => ({
      tipo: 'video' as const,
      id,
      url: `https://www.youtube.com/watch?v=${id}`,
      titulo: `Vídeo ${id}`,
      thumbnail: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
      views: 0
    })));
    const bodies = mockPagedFetch();
    // Limite coberto pela lista guardada não consulta a fonte.
    expect((await youtubeSearchDirect('termo alternativa curta', 10)).total).toBe(10);
    expect(bodies).toHaveLength(0);
    // Limite maior completa pela fonte direta até o pedido.
    const res = await youtubeSearchDirect('termo alternativa curta', 50);
    expect(res.total).toBe(50);
    expect(bodies.length).toBeGreaterThan(0);
  });

  test('fonte esgotada: total menor que o limite é o total real', async () => {
    globalThis.fetch = (async () => Response.json(page(ids('z', 3)))) as unknown as typeof fetch;
    const res = await youtubeSearchDirect('termo raro esgotado', 50);
    expect(res.total).toBe(3);
    expect(res.complete).toBe(true);
  });
});
