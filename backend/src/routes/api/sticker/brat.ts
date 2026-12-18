import { authMiddleware } from '@middlewares/authMiddleware';
import { TtpService } from '@services/ttp.service';
import { ValidatorUtil, assertNoAnimationParams } from '@utils/validator.util';
import { assertReadMethod, readRequestParams } from '@utils/request.util';

export async function stickerBratRoute(req: Request, url: URL): Promise<Response> {
  assertReadMethod(req);
  authMiddleware(req);
  const queryObj = await readRequestParams(req, url);
  assertNoAnimationParams(queryObj, '/api/sticker/abrat');
  const dto = ValidatorUtil.validateTtpPayload({ backgroundColor: '#ffffff', textColor: '#000000', position: 'left', ...queryObj });
  const imageBuffer = await TtpService.generateTtp(dto);
  return new Response(imageBuffer as unknown as BodyInit, {
    headers: { 'Content-Type': 'image/png', 'Content-Length': String(imageBuffer.length), 'Cache-Control': 'private, max-age=86400' }
  });
}
