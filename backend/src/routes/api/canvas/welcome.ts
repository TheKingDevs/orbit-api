import { CanvasService } from '@services/canvas.service';
import { ValidatorUtil } from '@utils/validator.util';
import { authMiddleware } from '@middlewares/authMiddleware';
import { assertReadMethod, readRequestParams } from '@utils/request.util';

export async function canvasWelcomeRoute(req: Request, url: URL): Promise<Response> {
  assertReadMethod(req);
  authMiddleware(req);

  const queryObj = await readRequestParams(req, url);
  const dto = ValidatorUtil.validateCanvasPayload(queryObj);

  const imageBuffer = await CanvasService.generateWelcomeCard(dto);

  return new Response(imageBuffer as unknown as BodyInit, {
    headers: {
      'Content-Type': 'image/png',
      'Cache-Control': 'private, max-age=86400'
    }
  });
}
