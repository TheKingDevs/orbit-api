import { describe, expect, test } from 'bun:test';
import { createCanvas } from '@napi-rs/canvas';
import { OcrService } from '@services/ocr.service';
import { ValidatorUtil } from '@utils/validator.util';
import { InvalidParameterError } from '@errors/index';

function textImage(lines: string[]): Uint8Array {
  const canvas = createCanvas(1100, 120 + lines.length * 70);
  const context = canvas.getContext('2d');
  context.fillStyle = 'white';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.fillStyle = 'black';
  context.font = '44px sans-serif';
  lines.forEach((line, index) => {
    context.fillText(line, 40, 80 + index * 70);
  });
  return new Uint8Array(canvas.toBuffer('image/png'));
}

describe('OCR', () => {
  test('idioma aceita auto, pt, en e es; rejeita desconhecido', () => {
    expect(ValidatorUtil.validateOcrPayload({ language: 'es' }).language).toBe('es');
    expect(ValidatorUtil.validateOcrPayload({ idioma: 'PT' }).language).toBe('pt');
    expect(ValidatorUtil.validateOcrPayload({ lang: 'en' }).language).toBe('en');
    expect(ValidatorUtil.validateOcrPayload({}).language).toBe('auto');
    expect(() => ValidatorUtil.validateOcrPayload({ language: 'fr' }))
      .toThrow(InvalidParameterError);
  });

  test('lê acentos em português, inglês e espanhol', async () => {
    if (!Bun.which('tesseract')) {
      console.warn('leitor de OCR indisponível; teste ignorado.');
      return;
    }
    const image = textImage([
      'Ação e coração: não é fácil, João!',
      'A reunião será às três, na praça.',
      'The café résumé naïve façade.',
      '¡Atención! El niño comió jamón.',
      '¿Dónde está la estación?'
    ]);

    const pt = await OcrService.recognize(image, 'pt');
    expect(pt.language).toBe('pt');
    expect(pt.text).toContain('coração');
    expect(pt.text).toContain('reunião');

    const en = await OcrService.recognize(image, 'en');
    expect(en.language).toBe('en');
    expect(en.text.toLowerCase()).toContain('café');

    // Sem os dados de espanhol no ambiente, a leitura cai para o
    // português e declara o idioma realmente usado — não finge 'es'.
    const es = await OcrService.recognize(image, 'es');
    expect(['es', 'pt']).toContain(es.language);
    expect(es.text).toMatch(/niño|nino|jamón|jamon/);
    if (es.language === 'es') {
      expect(es.text).toContain('niño');
      expect(es.text).toContain('estación');
    }
  }, 120_000);
});
