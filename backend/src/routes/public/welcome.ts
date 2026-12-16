import { APP_VERSION } from '@utils/appVersion';

export async function publicWelcomeRoute(): Promise<Response> {
  return Response.json({
    message: '🚀 Bem-vindo à Orbit API!',
    status: 'online',
    version: APP_VERSION,
    authentication: 'Envie sua chave de API no header x-apikey ou x-api-key.',
    storage_authentication: 'URLs em /storage/ exigem o mesmo header.',
    endpoints: {
      balance: 'GET /api/user/balance — plano, uso e saldo de requisições',
      key_rotate: 'POST /api/user/key/rotate — nova chave de API (sessão, JSON { confirm: true })',
      instagram: '/api/download/instagram?url=...&type=video',
      tiktok_audio: '/api/download/tiktok_audio?url=...',
      tiktok_video: '/api/download/tiktok_video?url=...',
      pinterest: '/api/download/pinterest?url=https://br.pinterest.com/pin/769834130090232508&type=image',
      spotify: '/api/download/spotify?url=https://open.spotify.com/track/... ou /api/download/spotify?name=nome%20da%20musica',
      threads: '/api/download/threads?url=https://www.threads.com/@usuario/post/...',
      google_drive: '/api/download/google-drive?url=https://drive.google.com/file/d/.../view',
      capcut: '/api/download/capcut?url=https://www.capcut.com/template-detail/...',
      twitter: '/api/download/twitter?url=https://x.com/usuario/status/...',
      play_audio: '/api/download/play_audio?name=nome%20da%20musica',
      play_video: '/api/download/play_video?name=nome%20do%20video',
      ytdl_audio: '/api/download/ytdl_audio?url=https://youtube.com/watch?v=...',
      ytdl_video: '/api/download/ytdl_video?url=https://youtube.com/watch?v=...',
      texto: '/api/ai/texto?query=...&model=rapido (ou equilibrado)',
      shazam: 'GET /api/ai/shazam?audioUrl=... ou POST /api/ai/shazam (file, até 50 MB)',
      image_generate: 'POST /api/ai/image (JSON: { prompt, width?, height?, seed?, model? })',
      jobs_create: 'POST /api/jobs — cria trabalho e responde 202 com o id. Imagem: { type: "image", prompt, width?, height?, seed?, model? }. Download: { type: "download", platform, url?, name?, mediaType? } — platform: spotify, soundcloud, play_audio, play_video, ytdl_audio, ytdl_video, instagram, pinterest, facebook, tiktok_video, tiktok_audio, tiktok_images, threads, twitter, capcut ou google-drive; name para play_* e spotify, url para os demais; mediaType é o tipo da mídia quando a plataforma tem mais de um (image, video, gif, album ou auto). Áudio longo: multipart com type "transcription" ou "audio-summary" e o arquivo no campo file (language?, style?, length?)',
      jobs_list: 'GET /api/jobs?limit=20 — seus trabalhos, do mais recente ao mais antigo',
      jobs_status: 'GET /api/jobs/:id — andamento do trabalho',
      jobs_cancel: 'DELETE /api/jobs/:id — cancela o trabalho',
      transcribe: 'POST /api/transcribe?language=auto (multipart/form-data, campo: file)',
      ocr: 'POST /api/ai/ocr?language=auto (multipart/form-data, campo: file)',
      summarize: 'POST /api/ai/summarize (JSON: text, language?, style?, length?)',
      audioSummarize: 'POST /api/audio/summarize?language=auto (multipart/form-data, campo: file)',
      canvas_welcome: '/api/canvas/welcome?username=Ornit — avatarUrl e bgUrl opcionais',
      canvas_goodbye: '/api/canvas/goodbye?username=Ornit — avatarUrl e bgUrl opcionais',
      canvas_ttp: '/api/canvas/ttp?text=Ol%C3%A1%20mundo',
      canvas_attp: '/api/canvas/attp?text=Ol%C3%A1%20mundo&effect=wave',
      canvas_effects: 'GET/POST /api/canvas/effects?effect=circle&url=...',
      sticker_ttp: '/api/sticker/ttp?text=Ol%C3%A1%20mundo',
      sticker_brat: '/api/sticker/brat?text=Ol%C3%A1%20mundo',
      sticker_abrat: '/api/sticker/abrat?text=Ol%C3%A1%20mundo',
      to_gif: 'POST /api/utility/to-gif (body: webp)'
    }
  });
}
