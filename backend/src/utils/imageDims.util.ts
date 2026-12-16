/**
 * Dimensões de imagem lidas do cabeçalho, sem processo externo:
 * medir com uma ferramenta externa custava uma partida de processo
 * por imagem só para ler dois números que estão nos primeiros bytes.
 * Formatos: PNG, JPEG, GIF, WebP (VP8/VP8L/VP8X) e BMP.
 * Devolve undefined quando o cabeçalho não é reconhecido — quem chama
 * decide o caminho alternativo.
 */
export interface ImageDimensions {
  width: number;
  height: number;
}

function valid(width: number, height: number): ImageDimensions | undefined {
  return Number.isSafeInteger(width) && Number.isSafeInteger(height) && width > 0 && height > 0
    ? { width, height }
    : undefined;
}

export function imageDimensions(data: Uint8Array): ImageDimensions | undefined {
  const b = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (b.length < 10) return undefined;

  // PNG: IHDR logo após a assinatura, largura/altura em big-endian.
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b.length >= 24) {
    return valid(b.readUInt32BE(16), b.readUInt32BE(20));
  }

  // GIF: largura/altura little-endian no descritor lógico.
  if (b.toString('ascii', 0, 3) === 'GIF') {
    return valid(b.readUInt16LE(6), b.readUInt16LE(8));
  }

  // BMP: cabeçalho DIB (altura pode vir negativa em bitmap invertido).
  if (b[0] === 0x42 && b[1] === 0x4d && b.length >= 26) {
    return valid(b.readInt32LE(18), Math.abs(b.readInt32LE(22)));
  }

  // WebP: contêiner RIFF com VP8X (dimensões do canvas), VP8L
  // (sem perda) ou VP8 (com perda).
  if (b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP' && b.length >= 30) {
    const kind = b.toString('ascii', 12, 16);
    if (kind === 'VP8X') {
      return valid(b.readUIntLE(24, 3) + 1, b.readUIntLE(27, 3) + 1);
    }
    if (kind === 'VP8L' && b[20] === 0x2f) {
      const bits = b.readUInt32LE(21);
      return valid((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1);
    }
    if (kind === 'VP8 ' && b[23] === 0x9d && b[24] === 0x01 && b[25] === 0x2a) {
      return valid(b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff);
    }
    return undefined;
  }

  // JPEG: varre os marcadores até um quadro SOF (dimensões nele).
  if (b[0] === 0xff && b[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < b.length) {
      if (b[offset] !== 0xff) return undefined;
      const marker = b[offset + 1];
      // Marcadores sem comprimento: RSTn, SOI, TEM.
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
        offset += 2;
        continue;
      }
      const length = b.readUInt16BE(offset + 2);
      if (length < 2) return undefined;
      const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isSof) {
        return valid(b.readUInt16BE(offset + 7), b.readUInt16BE(offset + 5));
      }
      offset += 2 + length;
    }
  }

  return undefined;
}
