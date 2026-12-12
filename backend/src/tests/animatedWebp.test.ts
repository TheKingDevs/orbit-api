import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { extractAnimatedWebpFrames, isAnimatedWebp } from '@utils/animatedWebp.util';

// WebP animado de 3 quadros 64x64, 150ms por quadro, gerado para o teste.
const ANIMATED_WEBP_BASE64 =
  'UklGRhIFAABXRUJQVlA4WAoAAAACAAAAPwAAPwAAQU5JTQYAAAAAAAAAAABBTk1G3AEAAAAAAAAAAD8AAD8AAJYAAAJWUDggxAEAAFALAJ0BKkAAQAA+bTSVRyQjIiEsFVgAgA2JYizAPhLQgOMA0OHW+q8XRkB4jHTA8wG3HdYBz4vsb/s76RhSz/FZqAdCvMma4w2wgm9At6YkKJhGpZulFIj5/Q3aTUJscrwEAAD+/cDxf2ybP9smz/bIUP6c4o85V7/HL3z79LncZC6/jUaHXcvfdvWGy2C8pkOcKBCqglfzrfffxvQcyWE6/v5Plte+H+0k6cQZlY3vP3NP+pvuFg3x2PK/NYl43RYiUK5z+aQJSKQcODRm5efVlTcamcUoiXP4wLfoSj0vRy6zZNATR3rtb3gfpFiADf6XSI//v/fJt//qP96xlkEC+nsFqH1ov5VWvJlgIyFkjSy1x1i7Nripf5NJK4UB0CzSpdp6qvHH/xj4U/89/n9Gd1t/+ddSB//3pnwXcrNA9iaIrboSfdWLVsxhRvg0HO76+9XR+ISx/j/mpQeiu8GxQly94zep9diak43JACiXQRv4dW5FyUx6ExzYd/jA2f6i/YjX4eWG5emLU079kCS0XNoSJX/9LmUfE7mZFrKyU3uY5fvJ9lep0eute7q3zRL4eieO9LbYKZ1FBiw0MRe+sQAAQU5NRpABAAAEAAAKAAAoAAAYAACWAAAAVlA4IHgBAACUCgCdASopABkAPmUoj0WDVIAAAMiWhIgH9AfAA3ZvIE8A9AH6gC2Ef4B+W+cEoL8A4hRhHQPxV/ADnDNAuwH4AYoEwAUgBvD5KXfGN7EPBtCv8+38ryHwJdzu5xAA/v6JJNMH/8jT/5Gn/gw4D/Br/4kn71gVMf//gOqtf+NTO3XHzIcTnSg3aznRxh3SsTIZTeSXtxAE4M1Kw/xRFrfCw1guCV9y6SMLfS3Kvj27H9y6SOb6pa9krePxO2Wm16fcRn/6kn+Z8p4ke61c4mej44xl7uVmd1fXLK6IqhU59Sjee3CXD++xZTDPRB6OQkRYz8VLuOF9ZRCOuYh+VvGmdYj+06R1mF8pdYUtW9Xyr03TuYJkelyBgg2krfZaUVWPDdiBl9Mi7DWKyn/yFb/90z/96Z/9rFjfU/xLdBvFKRXF+YO0YG4nP7+WuGmdt/P+7eX8KfPV/dtWf+dO/n8UWAwlCuE1yuY8fEcZUmONH+Je+JDPxsAAQU5NRmoBAAAMAAAKAAAnAAAYAACWAAAAVlA4IFIBAADUCACdASooABkAPmUoj0WDVIAAAMiWYAgYUQnqH4u8IFyAYTPZAIQb/ZX0gM0AmECrY/L/sAfp3vjvA2ltX+u6YAjm5+25gL6qsSkUKuxAAP7+iU+1/v8eC/3y+70vn8FwxLPLAEmtZTwYKSyt9uPBBfrZfgM27IygO5Z//+o09R4PwLQ/9NHjhFvJssmxKZf2sAPWsHXf8m9LsHwNtavfvf/8SuL9j6ii/oU2PpIOU6MWVvTp4saE8pWe0g/ZaotswuH2pD/sP9AD3RfXFZaAFI7xDa0ExqTe98Dq1kLvk98WWvXkxMLCx+EIegNKfSGaBrUEm5v+om6Gf/s4mTU5Kyym17Hl+f/yKwIjYFxjrFX/2AbK986WZ80XA/qie+QXYxR2c6iHJSrAX2xg36b0My1U0Btfj6Lf+UOb+jzjT23/wa/4OPFklSNEp1Prs5QAAA==';

describe('WebP animado para GIF', () => {
  test('detecta WebP animado e rejeita conteúdo comum', () => {
    const bytes = new Uint8Array(Buffer.from(ANIMATED_WEBP_BASE64, 'base64'));
    expect(isAnimatedWebp(bytes)).toBe(true);
    expect(isAnimatedWebp(new Uint8Array(Buffer.from('não é imagem')))).toBe(false);
  });

  test('extrai todos os quadros com as durações do arquivo', async () => {
    const bytes = new Uint8Array(Buffer.from(ANIMATED_WEBP_BASE64, 'base64'));
    const dir = mkdtempSync(join(tmpdir(), 'orbit-webp-test-'));
    try {
      const frames = await extractAnimatedWebpFrames(bytes, dir);
      expect(frames.length).toBe(3);
      expect(frames.map(frame => frame.durationMs)).toEqual([150, 150, 150]);
      for (const frame of frames) {
        const png = new Uint8Array(await Bun.file(frame.path).arrayBuffer());
        // Assinatura PNG
        expect(Array.from(png.subarray(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
