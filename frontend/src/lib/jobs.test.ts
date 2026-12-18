import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  buildDownloadJobPayload,
  buildImageJobPayload,
  classifyJobResult,
  isTerminalJobStatus,
  jobOfferForDoc,
  jobPollDelayMs,
  jobStatusLabel
} from "./jobs";

describe("trabalhos: corpo de criação", () => {
  test("imagem com parâmetros reais", () => {
    assert.deepEqual(
      buildImageJobPayload({
        prompt: " Uma raposa ",
        width: "1024",
        height: "768",
        seed: "42",
        model: "turbo"
      }),
      {
        payload: {
          type: "image",
          prompt: "Uma raposa",
          width: 1024,
          height: 768,
          seed: 42,
          model: "turbo"
        }
      }
    );
  });

  test("imagem sem descrição ou com tamanho fora do limite não envia", () => {
    const empty = buildImageJobPayload({ prompt: " " });
    assert.ok("error" in empty && /Descreva/.test(empty.error));
    const invalid = buildImageJobPayload({ prompt: "x", width: "10" });
    assert.ok("error" in invalid && /largura/.test(invalid.error));
  });

  test("plataforma unificada envia o código do tipo escolhido", () => {
    assert.deepEqual(
      buildDownloadJobPayload({
        platform: "tiktok",
        variant: "tiktok_images",
        url: "https://www.tiktok.com/@usuario/photo/1"
      }),
      {
        payload: {
          type: "download",
          platform: "tiktok_images",
          url: "https://www.tiktok.com/@usuario/photo/1"
        }
      }
    );
    // Play separado: cada item envia o próprio código; o valor
    // antigo unificado continua aceito como Play Áudio.
    const playVideo = buildDownloadJobPayload({ platform: "play_video", name: "gatos" });
    assert.ok("payload" in playVideo);
    assert.equal(playVideo.payload.platform, "play_video");
    const playDefault = buildDownloadJobPayload({ platform: "play", name: "Shape of You" });
    assert.ok("payload" in playDefault);
    assert.equal(playDefault.payload.platform, "play_audio");
    const directCode = buildDownloadJobPayload({
      platform: "ytdl_video",
      url: "https://youtu.be/x"
    });
    assert.ok("payload" in directCode);
    assert.equal(directCode.payload.platform, "ytdl_video");
    const invalidVariant = buildDownloadJobPayload({
      platform: "tiktok",
      variant: "play_audio",
      url: "https://vm.tiktok.com/x/"
    });
    assert.ok("error" in invalidVariant && /tipo válido/.test(invalidVariant.error));
  });

  test("download por nome, por link e por link ou nome", () => {
    assert.deepEqual(
      buildDownloadJobPayload({ platform: "play_audio", name: "Shape of You" }),
      { payload: { type: "download", platform: "play_audio", name: "Shape of You" } }
    );
    assert.deepEqual(
      buildDownloadJobPayload({ platform: "spotify", name: "Shape of You" }),
      { payload: { type: "download", platform: "spotify", name: "Shape of You" } }
    );
    assert.deepEqual(
      buildDownloadJobPayload({
        platform: "instagram",
        url: "https://www.instagram.com/p/abc/",
        mediaType: "album"
      }),
      {
        payload: {
          type: "download",
          platform: "instagram",
          url: "https://www.instagram.com/p/abc/",
          mediaType: "album"
        }
      }
    );
  });

  test("download sem campo principal ou com tipo inválido não envia", () => {
    const missing = buildDownloadJobPayload({ platform: "ytdl_video" });
    assert.ok("error" in missing && /link/.test(missing.error));
    const invalidType = buildDownloadJobPayload({
      platform: "pinterest",
      url: "https://br.pinterest.com/pin/1/",
      mediaType: "album"
    });
    assert.ok("error" in invalidType && /tipo de mídia/.test(invalidType.error));
    const unknown = buildDownloadJobPayload({ platform: "desconhecida", url: "https://x" });
    assert.ok("error" in unknown);
  });
});

describe("trabalhos: qualidade do YouTube", () => {
  test("quality chega ao corpo no tipo certo e fora da faixa não envia", () => {
    assert.deepEqual(
      buildDownloadJobPayload({
        platform: "ytdl", variant: "ytdl_video",
        url: "https://youtu.be/x", quality: "480"
      }),
      { payload: { type: "download", platform: "ytdl_video", url: "https://youtu.be/x", quality: "480" } }
    );
    const wrong = buildDownloadJobPayload({
      platform: "ytdl", variant: "ytdl_audio",
      url: "https://youtu.be/x", quality: "720"
    });
    assert.ok("error" in wrong && /qualidade do áudio/.test(wrong.error));
    const other = buildDownloadJobPayload({
      platform: "instagram", url: "https://www.instagram.com/reel/x/", quality: "720"
    });
    assert.ok("error" in other && /só funciona/.test(other.error));
  });

  test("oferta de trabalho leva a qualidade escolhida no playground", () => {
    const offer = jobOfferForDoc("/api/download/ytdl_video", {
      url: "https://youtu.be/x", quality: "1080"
    });
    assert.equal(offer?.payload.quality, "1080");
  });
});

describe("trabalhos: oferta nos recursos de origem recusada", () => {
  test("play, spotify e ytdl montam o trabalho dos campos preenchidos", () => {
    assert.equal(
      jobOfferForDoc("/api/download/play_audio", { name: "Shape of You" })?.payload.platform,
      "play_audio"
    );
    assert.equal(
      jobOfferForDoc("/api/download/play_video", { name: "gatos" })?.payload.platform,
      "play_video"
    );
    assert.deepEqual(
      jobOfferForDoc("/api/download/spotify", { url: "https://open.spotify.com/track/x" })
        ?.payload,
      { type: "download", platform: "spotify", url: "https://open.spotify.com/track/x" }
    );
    assert.equal(
      jobOfferForDoc("/api/download/ytdl_audio", { url: "https://youtu.be/x" })?.payload
        .platform,
      "ytdl_audio"
    );
    assert.equal(
      jobOfferForDoc("/api/download/ytdl_video", { url: "https://youtu.be/x" })?.payload
        .platform,
      "ytdl_video"
    );
  });

  test("sem campo principal ou fora da lista, não oferece", () => {
    assert.equal(jobOfferForDoc("/api/download/play_audio", {}), null);
    assert.equal(jobOfferForDoc("/api/download/instagram", { url: "https://x" }), null);
  });
});

describe("trabalhos: estado real e resultado", () => {
  test("estados finais e rótulos em português", () => {
    assert.equal(isTerminalJobStatus("queued"), false);
    assert.equal(isTerminalJobStatus("running"), false);
    assert.equal(isTerminalJobStatus("succeeded"), true);
    assert.equal(isTerminalJobStatus("failed"), true);
    assert.equal(jobStatusLabel("queued"), "Na fila");
    assert.equal(jobStatusLabel("running"), "Em execução");
  });

  test("consulta espaça depois de 30 segundos", () => {
    assert.equal(jobPollDelayMs(0), 2000);
    assert.equal(jobPollDelayMs(29_999), 2000);
    assert.equal(jobPollDelayMs(30_000), 5000);
  });

  test("resultado cai no preview certo", () => {
    assert.equal(classifyJobResult({ imageUrl: "https://x/i.png" }), "image");
    assert.equal(
      classifyJobResult({ downloadUrl: "https://x/a.mp3", mediaType: "audio" }),
      "media"
    );
    assert.equal(classifyJobResult({ media: [{ url: "https://x/v.mp4" }] }), "download");
    assert.equal(classifyJobResult({ imagens: ["https://x/1.jpg"] }), "tiktok-images");
    assert.equal(classifyJobResult({ text: "olá", summary: "resumo" }), "summary");
    assert.equal(classifyJobResult({ text: "transcrição" }), "text");
    assert.equal(classifyJobResult(null), "none");
    assert.equal(classifyJobResult({ success: true }), "none");
  });
});
