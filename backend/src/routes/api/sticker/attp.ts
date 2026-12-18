import { authMiddleware } from '@middlewares/authMiddleware';
import { TtpService } from '@services/ttp.service';
import { ValidatorUtil } from '@utils/validator.util';
import { assertReadMethod, readRequestParams } from '@utils/request.util';

export async function stickerAttpRoute(req: Request, url: URL): Promise<Response> {
  assertReadMethod(req);
  authMiddleware(req);

  const queryObj = await readRequestParams(req, url);
  const dto = ValidatorUtil.validateTtpPayload(queryObj);
  const gifBuffer = await TtpService.generateAttp(dto);

  return new Response(gifBuffer as unknown as BodyInit, {
    headers: {
      'Content-Type': 'image/gif',
      'Content-Length': String(gifBuffer.length),
      'Cache-Control': 'private, max-age=86400'
    }
  });
}
