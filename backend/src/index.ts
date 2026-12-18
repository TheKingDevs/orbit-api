import { router } from '@routes/index';
import { handleRouteError } from '@middlewares/errorHandler';
import { Logger } from '@utils/logger';
import { finalizeAuthenticatedRequest } from '@services/requestTrace.service';
import { failureStatusOf, settleRequestCharge } from '@services/chargeRefund.service';
import { runWithCacheHitTracking } from '@utils/cacheHit.util';
import { AppError } from '@errors/index';
import { normalizeBaseUrl } from '@utils/url.util';
import { bindRequestSocketIp, db } from '@utils/db.util';
import { isSecureRequest } from '@utils/cookies.util';
import { sessionManager } from '@services/session.service';
import { closeDatabase, connectDatabase } from '@services/mongo.service';
import { applyCorsHeaders, handleCorsRequest } from '@middlewares/corsMiddleware';
import { getConfiguredCorsOrigins } from '@utils/cors.util';
import { enforceAuthRateLimit } from '@utils/authRateLimit.util';
import { billingService } from '@modules/billing/billing.service';
import { TranscriptionService } from '@services/transcription.service';
import { devWorldBRService } from '@services/devworldbr.service';

const port = Number(process.env.PORT) || 3000;
const MAX_REQUEST_BODY_BYTES = 51 * 1024 * 1024;

function isBrowserNavigation(req: Request): boolean {
  return req.method === 'GET' && (req.headers.get('accept') ?? '').includes('text/html');
}

function applySecurityHeaders(req: Request, response: Response): Response {
  response.headers.set('X-Content-Type-Options', 'nosniff');
  response.headers.set('Referrer-Policy', 'no-referrer');
  response.headers.set('X-Frame-Options', 'DENY');
  response.headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  const pathname = new URL(req.url).pathname;
  if (pathname.startsWith('/api/') || pathname.startsWith('/storage/')) {
    response.headers.set('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; sandbox");
  }
  if (isSecureRequest(req)) {
    response.headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  return response;
}

function redirectToError(req: Request, statusCode: number): Response | null {
  if (!isBrowserNavigation(req)) return null;

  const frontendUrl = normalizeBaseUrl(process.env.FRONTEND_URL);
  if (!frontendUrl) return null;

  const safeStatus =
    Number.isInteger(statusCode) && statusCode >= 400 && statusCode <= 599
      ? statusCode
      : 500;
  const response = Response.redirect(`${frontendUrl}/erro/${safeStatus}`, 302);
  applySecurityHeaders(req, response);
  finalizeAuthenticatedRequest(req, response.status);
  return response;
}

async function start(): Promise<void> {
  process.on('unhandledRejection', (reason) => {
    const message = reason instanceof Error ? reason.message : String(reason);
    Logger.error(`Unhandled rejection: ${message}`, 'Process');
  });
  process.on('uncaughtException', (error) => {
    const message = error instanceof Error ? error.message : String(error);
    Logger.error(`Uncaught exception: ${message}`, 'Process');
  });

  if (process.env.NODE_ENV === 'production' && getConfiguredCorsOrigins().size === 0) {
    Logger.warning('Nenhuma origem web configurada: defina FRONTEND_URL, PUBLIC_BASE_URL ou CORS_ORIGIN para o navegador usar a sessão no painel.', 'Server');
  }

  await connectDatabase();
  await db.init();
  await billingService.init();
  await sessionManager.init();

  const server = Bun.serve({
    port,
    hostname: '0.0.0.0',
    maxRequestBodySize: MAX_REQUEST_BODY_BYTES,
    async fetch(req, server) {
      const url = new URL(req.url);
      if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/storage/')) {
        const mayMergeFullVideo = url.pathname === '/api/download/play_video' || url.pathname === '/api/download/ytdl_video';
        const heavyRoute = /\/(transcribe|audio\/summarize|ai\/(summarize|ocr|shazam|image|gpt|groq|gemini)|sticker\/|download\/)/.test(url.pathname);
        server.timeout(req, mayMergeFullVideo ? 180 : heavyRoute ? 120 : 30);
      }

      bindRequestSocketIp(req, server.requestIP(req)?.address);

      const corsResponse = handleCorsRequest(req);
      if (corsResponse) {
        return applySecurityHeaders(req, corsResponse);
      }

      try {
        enforceAuthRateLimit(req, server.requestIP(req)?.address);
        const { result: response, cacheHit } = await runWithCacheHitTracking(() => router(req));
        // Liquida a cobrança pelo desfecho: cache integral e falha
        // do servidor/origem estornam a cota; sucesso e erro do
        // usuário mantêm. O contador do dia nunca cai no estorno.
        settleRequestCharge(req, response.status, cacheHit);
        finalizeAuthenticatedRequest(req, response.status);
        const corsResponse = applyCorsHeaders(req, response);
        return applySecurityHeaders(req, corsResponse);
      } catch (error: any) {
        const statusCode = error instanceof AppError ? error.statusCode : 500;
        // Falha do servidor/origem depois da cobrança estorna a
        // cota, inclusive no caminho de redirecionamento do
        // navegador; erro do usuário (4xx) mantém a cobrança.
        settleRequestCharge(req, failureStatusOf(error));
        const redirect = redirectToError(req, statusCode);
        if (redirect) return applyCorsHeaders(req, redirect);

        const response = handleRouteError(error, url.pathname);
        finalizeAuthenticatedRequest(req, response.status);
        const corsResponse = applyCorsHeaders(req, response);
        return applySecurityHeaders(req, corsResponse);
      }
    }
  });

  Logger.success(`Orbit API rodando em http://0.0.0.0:${server.port}`, 'Server');
  // Só o fato, nunca o valor: é o que separa, no log hospedado,
  // "a chave não chegou ao serviço" de qualquer falha posterior da
  // rota alternativa principal de mídia.
  Logger.info(
    `Rota alternativa principal de mídia: ${devWorldBRService.hasProviderKey() ? 'configurada' : 'não configurada'}.`,
    'Server'
  );

  // Aquecimento é opt-in (ORBIT_WARMUP=1), não padrão: medido no
  // binário compilado, o processo ocioso já reside em ~240 MB
  // (runtime + canvas/fontes carregados na subida) e o aquecimento
  // da transcrição somava ~150 MB do modelo residente, chegando a
  // ~390 MB — numa instância de 512 MB sobravam ~120 MB de margem e
  // qualquer recurso pesado reiniciava o serviço, mesmo sem nenhuma
  // transcrição pedida. Sem aquecimento, o modelo carrega na
  // primeira transcrição (a assíncrona já responde 202 antes disso)
  // e quem só usa downloads/cartões nunca paga essa memória. Em
  // instância maior, ORBIT_WARMUP=1 volta a aquecer na subida.
  const warmUpEnabled = process.env.ORBIT_WARMUP === '1';
  const lightWarmUpTimer = warmUpEnabled ? setTimeout(() => {
    void (async () => {
      try {
        const [{ FontUtil }, { createCanvas }] = await Promise.all([
          import('@utils/font.util'),
          import('@napi-rs/canvas')
        ]);
        const canvas = createCanvas(64, 64);
        const ctx = canvas.getContext('2d');
        ctx.font = FontUtil.getFont(16, 'bold');
        ctx.fillText('Orbit', 0, 32);
        canvas.toBuffer('image/png');
      } catch {
        // Aquecimento é otimização: falha aqui não afeta o serviço.
      }
      for (const binary of ['ffmpeg', 'tesseract']) {
        const path = Bun.which(binary);
        if (!path) continue;
        try {
          const proc = Bun.spawn([path, '-version'], { stdout: 'ignore', stderr: 'ignore' });
          await proc.exited;
        } catch {
          // idem
        }
      }
    })();
  }, 1_500) : undefined;
  lightWarmUpTimer?.unref?.();

  // Aquece a transcrição em segundo plano, mas só depois que a
  // instância nova já passou na verificação de saúde do deploy:
  // carregar o modelo logo na subida satura a CPU do plano atual e
  // a instância nova nunca fica pronta. 30s após começar a ouvir, a
  // verificação já passou e o primeiro usuário não paga a carga.
  // Falha aqui não impede o serviço de subir; o motor carrega na
  // primeira chamada.
  const transcriptionWarmUpMs = (() => {
    const parsed = Number(process.env.TRANSCRIPTION_WARMUP_MS);
    return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : 30_000;
  })();
  const warmUpTimer = warmUpEnabled ? setTimeout(() => {
    void TranscriptionService.warmUp().catch(() => {
      Logger.warning('Aquecimento da transcrição falhou; o motor carrega na primeira chamada.', 'Server');
    });
  }, transcriptionWarmUpMs) : undefined;
  warmUpTimer?.unref?.();

  const shutdown = async () => {
    server.stop();
    await closeDatabase();
    process.exit(0);
  };

  process.once('SIGTERM', () => {
    void shutdown();
  });
  process.once('SIGINT', () => {
    void shutdown();
  });
}

start().catch(error => {
  const message = error instanceof Error ? error.message : String(error);
  Logger.error(`Falha ao iniciar a Orbit API: ${message}`, 'Server');
  process.exit(1);
});
