import { describe, expect, test } from 'bun:test';
import { handleRouteError } from '@middlewares/errorHandler';
import { InvalidParameterError, WarningError } from '@errors/index';
import { isInstagramVideoUrl } from '@utils/mediaMismatch.util';
import { ValidatorUtil, assertNoAnimationParams } from '@utils/validator.util';
import { assertReadMethod, assertSearchNameLength, readRequestParams } from '@utils/request.util';
import { detectSummaryLanguage } from '@services/localSummary.service';
import { normalizeYoutubeSearch } from '@services/devworldbr.service';
import { downloadPlayAudioRoute } from '@routes/api/download/play_audio';
import { stickerTtpRoute } from '@routes/api/sticker/ttp';
import { canvasWelcomeRoute } from '@routes/api/canvas/welcome';
import { userBalanceRoute } from '@routes/api/user/balance';
import { ytSearchRoute } from '@routes/api/search/youtube';
import { db } from '@utils/db.util';

const apiKey = db.getAllUsers()[0]?.apiKey || process.env.PUBLIC_API_KEY || 'public-token';
const auth = { 'x-apikey': apiKey };

describe('Matriz de parâmetros', () => {
  test('validação com snake_case público não é mascarada', async () => {
    const jobs = handleRouteError(
      new InvalidParameterError('O campo "platform" deve ser um dos valores: spotify, play_audio, play_video.'),
      '/api/jobs'
    );
    expect((await jobs.json() as any).message).toContain('play_audio');

    const image = handleRouteError(
      new InvalidParameterError('O campo "negative_prompt" não é mais aceito.'),
      '/api/ai/image'
    );
    expect((await image.json() as any).message).toContain('negative_prompt');
  });

  test('variável de ambiente e segredo continuam mascarados', async () => {
    for (const message of [
      'Falha ao ler MINHA_CHAVE_SECRETA do ambiente.',
      'Erro com api_key=abc123 na configuração.',
      'Token invalido: meu_token: xyz'
    ]) {
      const res = handleRouteError(new WarningError(message, 502), '/api/teste');
      const body = await res.json() as any;
      expect(body.message).not.toContain('MINHA_CHAVE_SECRETA');
      expect(body.message).not.toContain('abc123');
      expect(body.message).not.toContain('xyz');
    }
  });

  test('reel do Instagram é vídeo, publicação comum não', () => {
    expect(isInstagramVideoUrl('https://www.instagram.com/reel/DWK3Ku9jDpZ/')).toBe(true);
    expect(isInstagramVideoUrl('https://www.instagram.com/tv/abc/')).toBe(true);
    expect(isInstagramVideoUrl('https://www.instagram.com/p/abc/')).toBe(false);
  });

  test('efeitos fora da faixa e direção inválida são erro, não ajuste silencioso', () => {
    for (const payload of [
      { size: '9999' },
      { size: '8' },
      { blurRadius: '999' },
      { pixelSize: '1' },
      { upscaleFactor: '9' },
      { mirrorDirection: 'diagonal' }
    ]) {
      expect(() => ValidatorUtil.validateStickerPayload(payload)).toThrow(InvalidParameterError);
    }
    const ok = ValidatorUtil.validateStickerPayload({ size: '512', mirrorDirection: 'vertical' });
    expect(ok.size).toBe(512);
    expect(ok.mirrorDirection).toBe('vertical');
  });

  test('fontSize acima do teto real (110) é erro', () => {
    expect(() => ValidatorUtil.validateTtpPayload({ text: 'oi', fontSize: '111' })).toThrow();
    expect(ValidatorUtil.validateTtpPayload({ text: 'oi', fontSize: '110' }).fontSize).toBe(110);
  });

  test('sticker parado rejeita parâmetro de animação apontando o animado', async () => {
    expect(() => assertNoAnimationParams({ effect: 'wave' }, '/api/sticker/attp'))
      .toThrow('/api/sticker/attp');
    const req = new Request('http://localhost/api/sticker/ttp?text=oi&duration=3', { headers: auth });
    const error = await stickerTtpRoute(req, new URL(req.url)).catch((e) => e);
    expect(error.statusCode).toBe(422);
    expect(error.message).toContain('attp');
  });

  test('username só com espaços é erro e nome é aparado', () => {
    expect(() => ValidatorUtil.validateCanvasPayload({ username: '   ' })).toThrow();
    expect(ValidatorUtil.validateCanvasPayload({ username: '  Ana  ' }).username).toBe('Ana');
  });

  test('avatar que não carrega é erro simples nomeando o campo', async () => {
    const url = 'http://localhost/api/canvas/welcome?username=Ana&avatarUrl=' +
      encodeURIComponent('https://example.com/avatar-que-nao-existe-404.png');
    const req = new Request(url, { headers: auth });
    const error = await canvasWelcomeRoute(req, new URL(req.url)).catch((e) => e);
    expect(error.statusCode).toBe(422);
    expect(error.message).toContain('avatarUrl');
  });

  test('nome de busca acima de 500 é erro, não corte silencioso', async () => {
    expect(() => assertSearchNameLength('a'.repeat(501))).toThrow(InvalidParameterError);
    expect(assertSearchNameLength('  despacito  ')).toBe('despacito');

    // Corpo POST também é lido no download (antes só a query valia).
    const req = new Request('http://localhost/api/download/play_audio', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'a'.repeat(501) })
    });
    const error = await downloadPlayAudioRoute(req, new URL(req.url)).catch((e) => e);
    expect(error.message).toContain('500');
  });

  test('método errado é 405 e corpo POST mescla com a query', async () => {
    expect(() => assertReadMethod(new Request('http://localhost/', { method: 'DELETE' })))
      .toThrow('Método não permitido');

    const balanceReq = new Request('http://localhost/api/user/balance', { method: 'DELETE', headers: auth });
    const balanceError = await userBalanceRoute(balanceReq).catch((e) => e);
    expect(balanceError.statusCode).toBe(405);

    const req = new Request('http://localhost/api/sticker/ttp?text=query', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'body', fontSize: 80 })
    });
    const params = await readRequestParams(req, new URL(req.url));
    expect(params.text).toBe('query');
    expect(params.fontSize).toBe(80);
  });

  test('busca: limit fora da faixa é erro e limit corta a lista', async () => {
    db.resetRateLimitsForTests();
    const req = new Request('http://localhost/api/search/youtube?query=gatos&limit=999', { headers: auth });
    const error = await ytSearchRoute(req, new URL(req.url)).catch((e) => e);
    expect(error.message).toContain('limit');

    const raw = { data: Array.from({ length: 30 }, (_, i) => ({ id: `v${i}`, title: `t${i}` })) };
    const limited = normalizeYoutubeSearch(raw, 'gatos', 'pt', 5) as any;
    expect(limited.total).toBe(5);
    expect(limited.data).toHaveLength(5);
  });

  test('idioma detectado do resumo é o do texto', () => {
    expect(detectSummaryLanguage('O relatório mostra que a empresa cresceu muito depois da mudança e que os clientes ficaram mais satisfeitos com o serviço.')).toBe('pt');
    expect(detectSummaryLanguage('The report shows that the company grew after the change and that the customers were more satisfied with the service.')).toBe('en');
    expect(detectSummaryLanguage('12345')).toBe('auto');
  });
});
