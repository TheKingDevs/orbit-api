import { describe, expect, test } from 'bun:test';
import { validateSafeUrl } from '@utils/urlSecurity.util';
import { driveNativeExport } from '@services/btchDownloader.service';
import { tiktokImagesFromPicker } from '@services/devworldbr.service';
import { isDegenerateTranscript } from '@utils/transcriptionQuality.util';
import { looksPortuguese } from '@services/imageGeneration.service';

describe('exemplos dos playgrounds', () => {
  test('Drive aceita documento/planilha pública copiada de docs.google.com', () => {
    const url = 'https://docs.google.com/spreadsheets/d/1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms/edit';
    expect(validateSafeUrl(url, { platform: 'google-drive', fieldName: 'url' })).toBe(url);
    expect(driveNativeExport(url)?.extension).toBe('xlsx');
    // Host parecido não entra: só drive/docs exatos.
    expect(() => validateSafeUrl('https://docs.google.com.evil.example/spreadsheets/d/x/edit', {
      platform: 'google-drive',
      fieldName: 'url'
    })).toThrow();
    expect(() => validateSafeUrl('https://drive.google.com.evil.example/file/d/x/view', {
      platform: 'google-drive',
      fieldName: 'url'
    })).toThrow();
  });

  test('TikTok Imagens: carrossel de fotos vira imagens; sem foto é 422', () => {
    const result = tiktokImagesFromPicker([
      { type: 'photo', url: 'https://cdn.example/1.jpg' },
      { type: 'video', url: 'https://cdn.example/v.mp4' },
      { type: 'photo', url: 'https://cdn.example/2.jpg' }
    ]) as { imagens: string[] };
    expect(result.imagens).toEqual(['https://cdn.example/1.jpg', 'https://cdn.example/2.jpg']);

    let status: number | undefined;
    try {
      tiktokImagesFromPicker([{ type: 'video', url: 'https://cdn.example/v.mp4' }]);
    } catch (error) {
      status = (error as { statusCode?: number }).statusCode;
    }
    expect(status).toBe(422);
  });

  test('transcrição com loop de um caractere é degenerada', () => {
    expect(isDegenerateTranscript(`A'r pyr${'d'.repeat(120)} and really spending a lot of time`)).toBe(true);
    expect(isDegenerateTranscript('Well, I am John Hall, and I am the Dean of Westminster.')).toBe(false);
  });

  test('descrição em português é reconhecida para tradução; inglês não', () => {
    expect(looksPortuguese('Um gato laranja usando um chapéu azul, sentado em uma cadeira vermelha')).toBe(true);
    expect(looksPortuguese('Uma raposa em uma floresta iluminada por vaga-lumes')).toBe(true);
    expect(looksPortuguese('An orange cat wearing a blue hat, sitting on a red chair')).toBe(false);
    expect(looksPortuguese('a red car')).toBe(false);
  });
});
