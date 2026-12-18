import { z } from 'zod';
import { validateSafeUrl } from '@utils/urlSecurity.util';

const safeCanvasUrl = (fieldName: string) =>
  z.string()
    .max(2048, { message: `${fieldName} deve ter no máximo 2048 caracteres.` })
    .optional()
    .transform((val, ctx) => {
      if (!val || !val.trim()) return undefined;
      try {
        return validateSafeUrl(val, { fieldName });
      } catch (err: any) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: err.message || `${fieldName} contém uma URL inválida ou não permitida.`
        });
        return val;
      }
    });

export const CanvasSchema = z.object({
  username: z.string().trim().min(1, { message: 'Username é obrigatório.' }).max(100, { message: 'Username deve ter no máximo 100 caracteres.' }),
  avatarUrl: safeCanvasUrl('avatarUrl'),
  bgUrl: safeCanvasUrl('bgUrl'),
  title: z.string().trim().max(200, { message: 'Title deve ter no máximo 200 caracteres.' }).optional(),
  subtitle: z.string().trim().max(200, { message: 'Subtitle deve ter no máximo 200 caracteres.' }).optional(),
  titulo: z.string().trim().max(200, { message: 'Titulo deve ter no máximo 200 caracteres.' }).optional(),
  subtitulo: z.string().trim().max(200, { message: 'Subtitulo deve ter no máximo 200 caracteres.' }).optional()
});

export type CanvasDTO = z.infer<typeof CanvasSchema>;
