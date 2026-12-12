import { publicWelcomeRoute } from './public/welcome';
import { storageRoute } from './public/storage';

import { downloadPlayAudioRoute } from './api/download/play_audio';
import { downloadPlayVideoRoute } from './api/download/play_video';
import { downloadYtdlAudioRoute } from './api/download/ytdl_audio';
import { downloadYtdlVideoRoute } from './api/download/ytdl_video';
import { downloadPinterestRoute } from './api/download/pinterest';
import { downloadInstagramRoute } from './api/download/instagram';
import { downloadTikTokAudioRoute } from './api/download/tiktok_audio';
import { downloadTikTokVideoRoute } from './api/download/tiktok_video';
import { downloadTikTokImagesRoute } from './api/download/tiktok_images';
import { downloadFacebookRoute } from './api/download/facebook';
import { downloadSoundCloudRoute } from './api/download/soundcloud';
import { downloadCapCutRoute } from './api/download/capcut';
import { downloadSpotifyRoute } from './api/download/spotify';
import {
  downloadGoogleDriveRoute,
  downloadThreadsRoute,
  downloadTwitterRoute
} from './api/download/btch';

import { shazamRoute } from './api/ai/shazam';
import { textoRoute, legacyTextAiRoute } from './api/ai/texto';
import { imageGenerationRoute } from './api/ai/image';
import { submitJobRoute, listJobsRoute, getJobRoute, cancelJobRoute, legacyJobsRoute } from './api/jobs';
import { ocrRoute } from './api/ai/ocr';
import { summarizeRoute } from './api/ai/summarize';

import { ytSearchRoute } from './api/search/youtube';
import { ytSearchV2Route } from './api/search/youtubeV2';

import { canvasWelcomeRoute } from './api/canvas/welcome';
import { canvasGoodbyeRoute } from './api/canvas/goodbye';
import { canvasTtpRoute } from './api/canvas/ttp';
import { canvasAttpRoute } from './api/canvas/attp';
import { canvasEffectsRoute } from './api/canvas/effects';
import { stickerTtpRoute } from './api/sticker/ttp';
import { stickerAttpRoute } from './api/sticker/attp';
import { stickerAbratRoute } from './api/sticker/abrat';
import { toGifRoute } from './api/utility/to-gif';
import { stickerBratRoute } from './api/sticker/brat';

import { transcribeRoute } from './api/transcribe';
import { audioSummarizeRoute } from './api/audio/summarize';

import { userBalanceRoute } from './api/user/balance';
import { userKeyRoute } from './api/user/key';
import { userKeyRotateRoute } from './api/user/keyRotate';
import { userUsageRoute } from './api/user/usage';
import { billingCheckoutRoute } from './api/user/billingCheckout';
import { mercadoPagoWebhookRoute } from './api/webhooks/mercadoPago';

import { googleAuthRoute } from './api/auth/google';
import { googleCallbackRoute } from './api/auth/google/callback';
import { authSessionRoute } from './api/auth/session';
import { authLogoutRoute } from './api/auth/logout';

import { userManagerRoute } from './admin/userManager';
import { managerKeysRoute } from './admin/managerKeys';
import { adminUserDetailRoute } from './admin/userDetail';

import { deleteUserRoute } from './owner/deleteUser';
import { updatePlanRoute } from './owner/updatePlan';

import { NotFoundError } from '@errors/index';

export async function router(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;

  if (req.method === 'GET' && (path === '/' || path === '/api' || path === '/api/')) {
    return publicWelcomeRoute();
  }

  // --- STORAGE ---
  if ((req.method === 'GET' || req.method === 'HEAD') && path.startsWith('/storage/')) {
    return storageRoute(req, url);
  }

  // --- API USER & BALANCE ---
  if (req.method === 'GET' && path === '/api/user/key') return userKeyRoute(req);
  if (req.method === 'POST' && path === '/api/user/key/rotate') return userKeyRotateRoute(req);
  if (req.method === 'GET' && path === '/api/user/usage') return userUsageRoute(req, url);
  if (req.method === 'POST' && path === '/api/user/billing/checkout') return billingCheckoutRoute(req);
  if (req.method === 'POST' && path === '/api/webhooks/mercado-pago') return mercadoPagoWebhookRoute(req, url);
  if (path === '/api/user/balance') return userBalanceRoute(req);

  // --- API AUTH (Google OAuth) ---
  if (req.method === 'GET' && path === '/api/auth/google') return googleAuthRoute(req);
  if (req.method === 'GET' && path === '/api/auth/google/callback') return googleCallbackRoute(req);
  if (req.method === 'GET' && path === '/api/auth/session') return authSessionRoute(req);
  if (req.method === 'POST' && path === '/api/auth/logout') return authLogoutRoute(req);

  // --- API JOBS (trabalhos assíncronos, endpoint único) ---
  if (path === '/api/jobs') {
    if (req.method === 'POST') return submitJobRoute(req);
    if (req.method === 'GET') return listJobsRoute(req, url);
    return submitJobRoute(req);
  }
  if (path.startsWith('/api/jobs/')) {
    if (req.method === 'GET') return getJobRoute(req, url);
    if (req.method === 'DELETE') return cancelJobRoute(req, url);
    return getJobRoute(req, url);
  }
  // Endereços antigos por recurso: removidos (410 apontando para /api/jobs).
  if (
    path === '/api/ai/image/jobs' ||
    path.startsWith('/api/ai/image/jobs/') ||
    path === '/api/download/jobs' ||
    path.startsWith('/api/download/jobs/')
  ) {
    return legacyJobsRoute();
  }

  // --- API DOWNLOADS ---
  if (path === '/api/download/play_audio') return downloadPlayAudioRoute(req, url);
  if (path === '/api/download/play_video') return downloadPlayVideoRoute(req, url);
  if (path === '/api/download/ytdl_audio') return downloadYtdlAudioRoute(req, url);
  if (path === '/api/download/ytdl_video') return downloadYtdlVideoRoute(req, url);
  if (path === '/api/download/pinterest') return downloadPinterestRoute(req, url);
  if (path === '/api/download/instagram') return downloadInstagramRoute(req, url);
  if (path === '/api/download/tiktok_audio') return downloadTikTokAudioRoute(req, url);
  if (path === '/api/download/tiktok_video') return downloadTikTokVideoRoute(req, url);
  if (path === '/api/download/tiktok_images' || path === '/api/download/tiktok_slides') return downloadTikTokImagesRoute(req, url);
  if (path === '/api/download/facebook') return downloadFacebookRoute(req, url);
  if (path === '/api/download/soundcloud') return downloadSoundCloudRoute(req, url);
  if (path === '/api/download/spotify') return downloadSpotifyRoute(req, url);
  if (path === '/api/download/threads') return downloadThreadsRoute(req, url);
  if (path === '/api/download/google-drive' || path === '/api/download/gdrive') return downloadGoogleDriveRoute(req, url);
  if (path === '/api/download/capcut') return downloadCapCutRoute(req, url);
  if (path === '/api/download/twitter' || path === '/api/download/x') return downloadTwitterRoute(req, url);

  // --- API AI ---
  if (path === '/api/ai/shazam' || path === '/api/shazam') return shazamRoute(req, url);
  if (path === '/api/ai/texto') return textoRoute(req, url);
  // Endereços antigos por modelo: removidos (410 apontando para /api/ai/texto).
  if (
    path === '/api/ai/gpt' || path === '/api/gpt' ||
    path === '/api/ai/groq' || path === '/api/groq' ||
    path === '/api/ai/gemini' || path === '/api/gemini'
  ) {
    return legacyTextAiRoute();
  }
  if (path === '/api/ai/image') return imageGenerationRoute(req);
  if (path === '/api/ai/ocr') return ocrRoute(req, url);
  if (path === '/api/ai/summarize') return summarizeRoute(req);

  // --- API SEARCH ---
  if (path === '/api/search/youtube' || path === '/api/ytsearch') return ytSearchRoute(req, url);
  if (path === '/api/search/youtube/v2' || path === '/api/ytsearch_v2') return ytSearchV2Route(req, url);
  // --- API STICKER ---
  if (path === '/api/sticker/ttp') return stickerTtpRoute(req, url);
  if (path === '/api/sticker/attp') return stickerAttpRoute(req, url);
  if (path === '/api/sticker/brat') return stickerBratRoute(req, url);
  if (path === '/api/sticker/abrat') return stickerAbratRoute(req, url);
  if (path === '/api/utility/to-gif') return toGifRoute(req, url);

  // --- API CANVAS ---
  if (path === '/api/canvas/welcome') return canvasWelcomeRoute(req, url);
  if (path === '/api/canvas/goodbye') return canvasGoodbyeRoute(req, url);
  if (path === '/api/canvas/ttp' || path === '/api/ttp') return canvasTtpRoute(req, url);
  if (path === '/api/canvas/attp' || path === '/api/attp') return canvasAttpRoute(req, url);
  if (path === '/api/canvas/effects') return canvasEffectsRoute(req, url);
  if (path === '/api/transcribe' || path === '/api/audio/transcribe') return transcribeRoute(req, url);
  if (path === '/api/audio/summarize') return audioSummarizeRoute(req, url);

  // --- ADMIN ---
  if (path.startsWith('/api/admin/users/')) return adminUserDetailRoute(req, url);
  if (path === '/api/admin/users') return userManagerRoute(req);
  if (path === '/api/admin/keys') return managerKeysRoute(req);

  // --- OWNER ---
  if (path === '/api/owner/delete-user') return deleteUserRoute(req, url);
  if (path === '/api/owner/update-plan') return updatePlanRoute(req, url);

  throw new NotFoundError(`Página "${path}" não encontrada.`);
}
