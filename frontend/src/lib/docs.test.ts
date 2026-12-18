import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { DOCS, docVariant, effectiveDoc, resolveDoc } from "./docs";

describe("catálogo unificado", () => {
  test("um item de menu por recurso, com os tipos dentro", () => {
    const slugs = DOCS.map((doc) => doc.slug.join("/"));
    for (const slug of [
      "downloads/tiktok",
      "downloads/play",
      "downloads/ytdl",
      "pesquisa/youtube",
      "audio/transcricao",
      "canvas/cartoes",
      "stickers/gerar"
    ]) {
      assert.equal(slugs.filter((entry) => entry === slug).length, 1, slug);
    }
    for (const slug of [
      "downloads/tiktok-audio",
      "downloads/tiktok-video",
      "downloads/tiktok-images",
      "downloads/play-audio",
      "downloads/play-video",
      "downloads/ytdl-audio",
      "downloads/ytdl-video",
      "pesquisa/youtube_search",
      "pesquisa/youtube-v2",
      "audio/transcribe",
      "audio/summarize",
      "canvas/welcome",
      "canvas/goodbye",
      "stickers/ttp",
      "stickers/attp",
      "stickers/brat",
      "stickers/abrat"
    ]) {
      assert.ok(!slugs.includes(slug), slug);
    }
  });

  test("TikTok: cada tipo com endereço, exemplo e prévia próprios", () => {
    const resolved = resolveDoc(["downloads", "tiktok"]);
    assert.ok(resolved);
    const { doc } = resolved;
    assert.deepEqual(
      doc.variants?.map((variant) => variant.label),
      ["Vídeo", "Áudio", "Imagens"]
    );

    const video = effectiveDoc(doc, "video");
    assert.equal(video.path, "/api/download/tiktok_video");
    assert.equal(video.preview, "media");
    assert.match(video.example?.url ?? "", /vm\.tiktok\.com/);

    const audio = effectiveDoc(doc, "audio");
    assert.equal(audio.path, "/api/download/tiktok_audio");
    assert.equal(audio.preview, "media");

    const imagens = effectiveDoc(doc, "imagens");
    assert.equal(imagens.path, "/api/download/tiktok_images");
    assert.equal(imagens.preview, "tiktok-images");
    assert.match(imagens.example?.url ?? "", /\/photo\//);

    // Tipo desconhecido cai no primeiro, nunca em endereço quebrado.
    assert.equal(effectiveDoc(doc, "gif").variantId, "video");
    assert.equal(docVariant(doc)?.id, "video");
  });

  test("endereço antigo abre o recurso unificado no tipo certo", () => {
    const cases: [string[], string, string][] = [
      [["downloads", "tiktok-audio"], "downloads/tiktok", "audio"],
      [["downloads", "tiktok-images"], "downloads/tiktok", "imagens"],
      [["downloads", "play-video"], "downloads/play", "video"],
      [["downloads", "ytdl-audio"], "downloads/ytdl", "audio"],
      [["pesquisa", "youtube_search"], "pesquisa/youtube", "v1"],
      [["pesquisa", "youtube-v2"], "pesquisa/youtube", "v2"],
      [["audio", "summarize"], "audio/transcricao", "resumir"],
      [["canvas", "goodbye"], "canvas/cartoes", "despedida"],
      [["stickers", "brat"], "stickers/gerar", "brat"]
    ];
    for (const [slug, canonical, variantId] of cases) {
      const resolved = resolveDoc(slug);
      assert.ok(resolved, slug.join("/"));
      assert.equal(resolved.doc.slug.join("/"), canonical);
      assert.equal(resolved.variantId, variantId);
      assert.equal(effectiveDoc(resolved.doc, resolved.variantId).variantId, variantId);
    }
    assert.equal(resolveDoc(["downloads", "nao-existe"]), undefined);
  });

  test("nenhum endereço de tipo se repete no catálogo", () => {
    const paths = DOCS.flatMap((doc) =>
      doc.variants ? doc.variants.map((variant) => variant.path) : [doc.path]
    ).filter(Boolean);
    assert.equal(new Set(paths).size, paths.length);
  });
});
