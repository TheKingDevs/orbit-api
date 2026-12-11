import { createSdkRoute } from '@routes/api/sdkHandler';
import { btchDownloaderService } from '@services/btchDownloader.service';

export const downloadThreadsRoute = createSdkRoute(
  ['url', 'link', 'URL'],
  value => btchDownloaderService.download('threads', value)
);

export const downloadGoogleDriveRoute = createSdkRoute(
  ['url', 'link', 'URL'],
  value => btchDownloaderService.download('google-drive', value)
);

export const downloadTwitterRoute = createSdkRoute(
  ['url', 'link', 'URL'],
  value => btchDownloaderService.download('twitter', value)
);
