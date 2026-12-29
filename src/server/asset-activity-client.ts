import { activityResponse, activityWindow, type ActivityWindow } from '../application/asset-activity.js';
import type { TrustedHuahuoIdentity } from '../auth/trusted-identity.js';
import { ServerHttpClient, type ServerHttpClientOptions } from './http-client.js';

export class ActivityClient {
  private readonly http: ServerHttpClient;

  constructor(private readonly identity: TrustedHuahuoIdentity, options: ServerHttpClientOptions = {}) {
    this.http = new ServerHttpClient(options);
  }

  read(window: ActivityWindow, signal?: AbortSignal) {
    const input = activityWindow.parse(window);
    return this.http.post('/internal/v1/content-assets/activity', input, activityResponse(input), {
      identity: this.identity, signal, timeoutMs: 5000,
    });
  }
}
