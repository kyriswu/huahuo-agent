import { getProxyForUrl } from 'proxy-from-env';
import { connect } from 'node:net';

export function checkEgress(env = process.env) {
  const proxy = URL.parse(env.HTTPS_PROXY ?? '');
  if (!proxy || proxy.protocol !== 'http:' || proxy.username || proxy.password
      || proxy.pathname !== '/' || proxy.search || proxy.hash || env.NODE_USE_ENV_PROXY !== '1'
      || !env.NO_PROXY?.trim() || env.NO_PROXY.split(',').some(entry => /[\s*]/u.test(entry.trim()))
      || ['HTTP_PROXY','https_proxy','http_proxy','no_proxy','ALL_PROXY','all_proxy'].some(key => env[key]?.trim()))
    throw Error('AGENT_EGRESS_CONFIG_INVALID');

  const internal = [env.HUAHUO_SERVER_BASE_URL, 'http://127.0.0.1', 'http://localhost',
    env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT].filter(Boolean);
  if (internal.some(url => getProxyForUrl('https://' + new URL(url).host)))
    throw Error('AGENT_EGRESS_INTERNAL_INVALID');
  const models = ['https://api.deepseek.com', 'https://api.openai.com',
    env.CLIPROXY_BASE_URL || 'https://cli-proxy-api.devtool.uk/v1'];
  if (models.some(url => URL.parse(url)?.protocol !== 'https:' || getProxyForUrl(url) !== env.HTTPS_PROXY))
    throw Error('AGENT_EGRESS_MODEL_INVALID');
  return proxy;
}

export async function verifyProxy(proxy) {
  const socket = connect({host: proxy.hostname, port: Number(proxy.port || 80), signal: AbortSignal.timeout(4000)});
  try {
    await new Promise((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
  } catch {
    throw Error('AGENT_EGRESS_UNAVAILABLE');
  } finally {
    socket.destroy();
  }
}
