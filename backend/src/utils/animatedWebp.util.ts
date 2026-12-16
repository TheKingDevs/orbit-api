import { createCanvas, loadImage } from '@napi-rs/canvas';
import { join } from 'path';

// O decodificador WebP do ffmpeg não lê WebP animado (falha com
// "image data not found"), então os quadros são extraídos aqui: cada
// quadro (ANMF) vira um WebP isolado decodificado pelo canvas e é
// composto sobre o quadro anterior respeitando recorte, mistura e
// descarte definidos no arquivo.

const MAX_FRAMES = 300;
const MAX_CANVAS_PIXELS = 16 * 1024 * 1024;
const MAX_CANVAS_SIDE = 4096;

interface Chunk {
  type: string;
  data: Buffer;
}

export interface ExtractedFrame {
  path: string;
  durationMs: number;
}

function readChunks(buf: Buffer, start: number, end: number): Chunk[] {
  const chunks: Chunk[] = [];
  let offset = start;
  while (offset + 8 <= end) {
    const type = buf.toString('ascii', offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    if (dataStart + size > end) throw new Error('Arquivo WebP truncado.');
    chunks.push({ type, data: buf.subarray(dataStart, dataStart + size) });
    offset = dataStart + size + (size % 2);
  }
  return chunks;
}

function chunkBuffer(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.write(type, 'ascii');
  head.writeUInt32LE(data.length, 4);
  const parts = [head, data];
  if (data.length % 2) parts.push(Buffer.alloc(1));
  return Buffer.concat(parts);
}

function riffBuffer(parts: Buffer[]): Buffer {
  const body = Buffer.concat([Buffer.from('WEBP', 'ascii'), ...parts]);
  const head = Buffer.alloc(8);
  head.write('RIFF', 'ascii');
  head.writeUInt32LE(body.length, 4);
  return Buffer.concat([head, body]);
}

export function isAnimatedWebp(input: Uint8Array): boolean {
  if (input.byteLength < 21) return false;
  const buf = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WEBP') {
    return false;
  }
  try {
    return readChunks(buf, 12, buf.length).some(chunk => chunk.type === 'ANMF');
  } catch {
    return false;
  }
}

export interface AnimatedWebpInfo {
  width: number;
  height: number;
  durationsMs: number[];
}

/** Dimensões e duração de cada quadro, lidas só dos cabeçalhos. */
export function animatedWebpInfo(input: Uint8Array): AnimatedWebpInfo {
  const buf = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  const top = readChunks(buf, 12, buf.length);
  const vp8x = top.find(chunk => chunk.type === 'VP8X');
  if (!vp8x || vp8x.data.length < 10) throw new Error('WebP animado sem cabeçalho válido.');
  const width = vp8x.data.readUIntLE(4, 3) + 1;
  const height = vp8x.data.readUIntLE(7, 3) + 1;
  if (width > MAX_CANVAS_SIDE || height > MAX_CANVAS_SIDE || width * height > MAX_CANVAS_PIXELS) {
    throw new Error('A imagem animada é grande demais para converter.');
  }
  const frameChunks = top.filter(chunk => chunk.type === 'ANMF');
  if (frameChunks.length === 0) throw new Error('WebP sem quadros de animação.');
  if (frameChunks.length > MAX_FRAMES) {
    throw new Error('A imagem animada tem quadros demais para converter.');
  }
  return {
    width,
    height,
    durationsMs: frameChunks.map(chunk => {
      if (chunk.data.length < 16) throw new Error('Quadro de animação inválido.');
      return Math.min(60_000, Math.max(20, chunk.data.readUIntLE(12, 3) || 100));
    })
  };
}

async function composeAnimatedWebpFrames(
  input: Uint8Array,
  onFrame: (canvas: ReturnType<typeof createCanvas>, durationMs: number, index: number) => Promise<void>
): Promise<void> {
  const buf = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  const top = readChunks(buf, 12, buf.length);
  const vp8x = top.find(chunk => chunk.type === 'VP8X');
  if (!vp8x || vp8x.data.length < 10) throw new Error('WebP animado sem cabeçalho válido.');

  const width = vp8x.data.readUIntLE(4, 3) + 1;
  const height = vp8x.data.readUIntLE(7, 3) + 1;
  if (
    width > MAX_CANVAS_SIDE ||
    height > MAX_CANVAS_SIDE ||
    width * height > MAX_CANVAS_PIXELS
  ) {
    throw new Error('A imagem animada é grande demais para converter.');
  }

  const frameChunks = top.filter(chunk => chunk.type === 'ANMF');
  if (frameChunks.length === 0) throw new Error('WebP sem quadros de animação.');
  if (frameChunks.length > MAX_FRAMES) {
    throw new Error('A imagem animada tem quadros demais para converter.');
  }

  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');

  // Fundo definido no bloco ANIM (BGRA), quando presente e opaco.
  const anim = top.find(chunk => chunk.type === 'ANIM');
  if (anim && anim.data.length >= 4 && anim.data[3] > 0) {
    ctx.fillStyle = `rgba(${anim.data[2]}, ${anim.data[1]}, ${anim.data[0]}, ${anim.data[3] / 255})`;
    ctx.fillRect(0, 0, width, height);
  }

  let disposePrevious = false;
  let previousRect = { x: 0, y: 0, w: width, h: height };

  for (let index = 0; index < frameChunks.length; index += 1) {
    const data = frameChunks[index].data;
    if (data.length < 16) throw new Error('Quadro de animação inválido.');
    const x = data.readUIntLE(0, 3) * 2;
    const y = data.readUIntLE(3, 3) * 2;
    const w = data.readUIntLE(6, 3) + 1;
    const h = data.readUIntLE(9, 3) + 1;
    const durationMs = Math.min(60_000, Math.max(20, data.readUIntLE(12, 3) || 100));
    const flags = data[15];
    const dispose = (flags >> 1) & 1;
    const noBlend = flags & 1;
    if (x + w > width || y + h > height) throw new Error('Quadro fora da área da imagem.');

    if (disposePrevious) {
      ctx.clearRect(previousRect.x, previousRect.y, previousRect.w, previousRect.h);
    }

    const subChunks = readChunks(data, 16, data.length).filter(
      chunk => chunk.type === 'ALPH' || chunk.type === 'VP8 ' || chunk.type === 'VP8L'
    );
    if (!subChunks.some(chunk => chunk.type === 'VP8 ' || chunk.type === 'VP8L')) {
      throw new Error('Quadro de animação sem imagem.');
    }
    const hasAlpha = subChunks.some(chunk => chunk.type === 'ALPH');
    const header = Buffer.alloc(10);
    header[0] = hasAlpha ? 0x10 : 0;
    header.writeUIntLE(w - 1, 4, 3);
    header.writeUIntLE(h - 1, 7, 3);
    const standalone = riffBuffer([
      chunkBuffer('VP8X', header),
      ...subChunks.map(chunk => chunkBuffer(chunk.type, Buffer.from(chunk.data)))
    ]);
    const image = await loadImage(standalone);

    if (noBlend) ctx.clearRect(x, y, w, h);
    ctx.drawImage(image, x, y, w, h);

    await onFrame(canvas, durationMs, index);

    disposePrevious = dispose === 1;
    previousRect = { x, y, w, h };
  }
}

export async function extractAnimatedWebpFrames(
  input: Uint8Array,
  directory: string
): Promise<ExtractedFrame[]> {
  const frames: ExtractedFrame[] = [];
  await composeAnimatedWebpFrames(input, async (canvas, durationMs, index) => {
    const path = join(directory, `frame-${String(index).padStart(4, '0')}.png`);
    await Bun.write(path, canvas.toBuffer('image/png'));
    frames.push({ path, durationMs });
  });
  return frames;
}

/**
 * Quadros compostos como pixels crus (RGBA), um de cada vez: quem
 * converte para GIF alimenta o codificador em fluxo, sem codificar
 * cada quadro em PNG em disco para decodificar logo em seguida —
 * essa ida e volta era a maior parte do tempo da conversão.
 */
export async function streamAnimatedWebpFrames(
  input: Uint8Array,
  onFrame: (rgba: Buffer, durationMs: number, index: number) => Promise<void>
): Promise<void> {
  await composeAnimatedWebpFrames(input, async (canvas, durationMs, index) => {
    await onFrame(canvas.data(), durationMs, index);
  });
}
