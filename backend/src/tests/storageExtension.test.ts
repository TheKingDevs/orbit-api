import { describe, expect, test } from 'bun:test';
import { existsSync, unlinkSync } from 'fs';
import { join } from 'path';
import { storageService } from '@services/storage.service';

describe('Extensão do arquivo entregue', () => {
  test('áudio AAC de origem .m4a não é entregue com nome .mp3', async () => {
    const stored = await storageService.registerRemote(
      'https://cdn.example.com/musica.m4a?token=abc',
      'audio',
      'mp3'
    );
    try {
      expect(stored.extension).toBe('m4a');
      expect(stored.filename.endsWith('.m4a')).toBe(true);
    } finally {
      const ref = join(storageService.directory, `${stored.filename}.ref`);
      if (existsSync(ref)) unlinkSync(ref);
    }
  });

  test('áudio em contêiner .mp4 é entregue como .m4a', async () => {
    const stored = await storageService.registerRemote(
      'https://cdn.example.com/musica.mp4',
      'audio',
      'mp3'
    );
    try {
      expect(stored.extension).toBe('m4a');
    } finally {
      const ref = join(storageService.directory, `${stored.filename}.ref`);
      if (existsSync(ref)) unlinkSync(ref);
    }
  });

  test('sem extensão na URL, vale a sugestão do chamador', async () => {
    const stored = await storageService.registerRemote(
      'https://cdn.example.com/stream?id=123',
      'audio',
      'mp3'
    );
    try {
      expect(stored.extension).toBe('mp3');
    } finally {
      const ref = join(storageService.directory, `${stored.filename}.ref`);
      if (existsSync(ref)) unlinkSync(ref);
    }
  });
});
