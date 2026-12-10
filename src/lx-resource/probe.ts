/**
 * 音频地址探活：只拦截“明确不是音频”的结果（HTML/JSON 错误页、404、过小文件），
 * 网络错误、403/405 等不确定情况放行，避免误杀需要在客户端带头播放的 CDN 地址。
 * 典型场景：网易云 outer/url 对无权限歌曲返回 HTML 页面而非音频，
 * 若不探活，换源链会把这个假成功当真，停止继续换源。
 */
const MIN_AUDIO_BYTES = 150_000;

export async function probeAudioUrl(url: string, timeoutMs = 4_000): Promise<boolean> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (/\.m3u8($|\?)/i.test(parsed.pathname + parsed.search)) return true;
  // QQ 音乐 CDN 地址带签名且可能一次性/IP 绑定，探活请求本身会把地址烧掉，跳过。
  if (parsed.hostname.endsWith('qqmusic.qq.com')) return true;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      headers: { Range: 'bytes=0-1' },
      redirect: 'follow',
      signal: controller.signal
    });
    void response.body?.cancel().catch(() => undefined);
    if (response.status === 404 || response.status === 410) return false;
    if (response.status !== 200 && response.status !== 206) return true;
    const type = (response.headers.get('content-type') || '').toLowerCase();
    if (type.startsWith('text/') || type.includes('json') || type.includes('html')) return false;
    const range = /\/(\d+)$/.exec(response.headers.get('content-range') || '');
    const total = range ? Number(range[1]) : Number(response.headers.get('content-length') || 0);
    return !(total > 0 && total < MIN_AUDIO_BYTES);
  } catch {
    return true;
  } finally {
    clearTimeout(timer);
  }
}
