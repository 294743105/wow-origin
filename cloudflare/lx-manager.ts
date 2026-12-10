import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { Buffer } from 'node:buffer';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { TrackUrl } from 'aduoer-wow-sdk';
import type { AppLxSourceManager } from '../src/app';
import type { MusicPlatform } from '../src/types';
import type { LxPlatform, LxQuality, LxResolveOptions } from '../src/lx-resource/types';
import { getExactLxQuality } from '../src/lx-resource/quality';
import { getLxQualityCandidates, mapLxQualityToTrackUrl, selectLxPlatform, sourceLabel } from '../src/lx-resource/config';
import * as bundled from './generated/lx-source';

const bundledLxSource: any = (bundled as any).bundledLxSource || { enabled: false, name: '', digest: '' };
const bundledLxSources: any[] = Array.isArray((bundled as any).bundledLxSources) && (bundled as any).bundledLxSources.length
  ? (bundled as any).bundledLxSources
  : (bundledLxSource.enabled ? [bundledLxSource] : []);
const bundledLxInstallers: Array<(globalThis: any, console: Console) => void> =
  Array.isArray((bundled as any).bundledLxInstallers) && (bundled as any).bundledLxInstallers.length
    ? (bundled as any).bundledLxInstallers
    : ((bundled as any).installBundledLxSource ? [(bundled as any).installBundledLxSource] : []);
const bundledLxRawScripts: string[] = Array.isArray((bundled as any).bundledLxRawScripts)
  ? (bundled as any).bundledLxRawScripts
  : [];
import { diagnosticError, logLxResolution, safeDiagnosticText, upstreamResponse } from '../src/lx-resource/diagnostics';
import { probeAudioUrl } from '../src/lx-resource/probe';

const log = require('../core/Logger').createConsole({ component: 'lx-source' });

const EVENT_NAMES = { request: 'request', inited: 'inited', updateAlert: 'updateAlert' } as const;
const QUALITIES: LxQuality[] = ['128k', '320k', 'flac', 'flac24bit', 'hires', 'atmos', 'master'];
const DEFAULT_CHAIN_TIMEOUT_MS = 25_000;
const DEFAULT_ATTEMPT_TIMEOUT_MS = 7_000;
const BREAKER_FAILURES = 6;
const BREAKER_COOLDOWN_MS = 60_000;

type SourceCapability = { actions: string[]; qualities: LxQuality[] };
type RequestHandler = (input: Record<string, unknown>) => unknown;
const requestContext = new AsyncLocalStorage<Record<string, unknown>[]>();

function recordUpstream(summary: Record<string, unknown>): void {
  const responses = requestContext.getStore();
  if (!responses) return;
  responses.push(summary);
  if (responses.length > 5) responses.shift();
}

function trackUrl(url: string, quality: LxQuality, platform: MusicPlatform): TrackUrl {
  if (url.length > 2048) throw new Error('洛雪源返回的地址过长');
  const parsed = new URL(url);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('洛雪源返回了非 HTTP 地址');
  return mapLxQualityToTrackUrl(url, quality, platform);
}

function parseBody(raw: Buffer): unknown {
  const text = raw.toString();
  try { return JSON.parse(text); } catch { return text; }
}

function request(
  url: string,
  options: Record<string, any> = {},
  callback: (error: unknown, response: unknown, body: unknown) => void
): () => void {
  const controller = new AbortController();
  const timeout = Math.min(Math.max(Number(options.timeout) || 20_000, 1), 60_000);
  const timer = setTimeout(() => controller.abort(), timeout);
  const headers = new Headers(options.headers || {});
  let body = options.body;
  if (body === undefined && options.form) {
    body = new URLSearchParams(Object.entries(options.form).map(([key, value]): [string, string] => [key, String(value)]));
    if (!headers.has('content-type')) headers.set('content-type', 'application/x-www-form-urlencoded');
  } else if (body === undefined && options.formData) {
    const formData = new FormData();
    for (const [key, value] of Object.entries(options.formData)) {
      if (value === undefined || value === null) continue;
      if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
        formData.append(key, new Blob([value as Uint8Array]), key);
      } else {
        formData.append(key, String(value));
      }
    }
    body = formData;
  }
  void fetch(url, {
    method: options.method || 'GET',
    headers,
    body,
    redirect: 'follow',
    signal: controller.signal
  }).then(async (response) => {
    const raw = Buffer.from(await response.arrayBuffer());
    if (raw.byteLength > 20 * 1024 * 1024) throw new Error('洛雪源请求响应超过 20 MiB');
    const parsed = parseBody(raw);
    recordUpstream(upstreamResponse(response.status, parsed));
    callback(null, {
      statusCode: response.status,
      statusMessage: response.statusText,
      headers: Object.fromEntries(response.headers),
      bytes: raw.byteLength,
      raw,
      body: parsed
    }, parsed);
  }).catch((error) => {
    recordUpstream(diagnosticError(error));
    callback(error, null, null);
  }).finally(() => clearTimeout(timer));
  return () => controller.abort();
}

function zlibCall(method: 'inflate' | 'deflate', input: Uint8Array): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    zlib[method](input, (error, result) => error ? reject(error) : resolve(result));
  });
}


type RegisteredSource = {
  info: any;
  handler?: RequestHandler;
  capabilities: Partial<Record<LxPlatform, SourceCapability>>;
  failures: number;
  cooldownUntil: number;
};

export class CloudflareLxSourceManager implements AppLxSourceManager {
  private readonly sources: RegisteredSource[] = [];

  constructor() {
    bundledLxSources.forEach((info, index) => {
      const registered: RegisteredSource = { info, capabilities: {}, failures: 0, cooldownUntil: 0 };
      try {
        this.installSource(registered, bundledLxInstallers[index], bundledLxRawScripts[index] || '');
        if (registered.handler) {
          this.sources.push(registered);
          log.info(`[lx-source:${sourceLabel(info.name || '未命名源', info.digest || '')}] 注册成功，支持 ${Object.keys(registered.capabilities).join('/') || '待初始化'}`);
        } else {
          log.warn(`[lx-source:${info.name || '未命名源'}] 没有注册 request 处理器，已跳过`);
        }
      } catch (error) {
        // 单条音源初始化失败不能拖垮整个 Worker，其余源照常组成换源链。
        log.error(`[lx-source:${info.name || '未命名源'}] 初始化失败，已跳过`, diagnosticError(error));
      }
    });
  }

  private installSource(registered: RegisteredSource, install: ((g: any, c: Console) => void) | undefined, rawScript: string): void {
    if (!install) throw new Error('缺少音源安装器');
    const info = registered.info;
    const lx = {
      EVENT_NAMES,
      request,
      on: async (event: string, handler: RequestHandler) => {
        if (event !== EVENT_NAMES.request || typeof handler !== 'function') throw new Error('不支持的洛雪事件');
        registered.handler = handler;
      },
      send: async (event: string, data?: any) => {
        if (event === EVENT_NAMES.updateAlert) return;
        if (event !== EVENT_NAMES.inited) throw new Error('不支持的洛雪事件');
        for (const platform of ['tx', 'wy', 'kg', 'kugou', 'kw'] as const) {
          const source = data?.sources?.[platform];
          const qualities = Array.isArray(source?.qualitys)
            ? source.qualitys.filter((item: unknown): item is LxQuality => QUALITIES.includes(item as LxQuality))
            : [];
          if (Array.isArray(source?.actions) && source.actions.includes('musicUrl') && qualities.length) {
            registered.capabilities[platform] = { actions: ['musicUrl'], qualities };
          }
        }
      },
      utils: {
        crypto: {
          aesEncrypt(input: Uint8Array | string, mode: string, key: crypto.CipherKey, iv: crypto.BinaryLike | null) {
            const cipher = crypto.createCipheriv(mode, key, iv);
            const data = typeof input === 'string' ? Buffer.from(input) : Buffer.from(input as Uint8Array);
            return Buffer.concat([cipher.update(data), cipher.final()]);
          },
          rsaEncrypt(input: Uint8Array, key: crypto.KeyLike) {
            const buffer = Buffer.from(input);
            const padded = Buffer.concat([Buffer.alloc(Math.max(0, 128 - buffer.length)), buffer]);
            return crypto.publicEncrypt({ key, padding: crypto.constants.RSA_NO_PADDING }, padded);
          },
          randomBytes: (size: number) => crypto.randomBytes(size),
          md5: (value: string) => crypto.createHash('md5').update(value).digest('hex')
        },
        buffer: {
          from: (...args: any[]) => (Buffer.from as any)(...args),
          bufToString: (value: Uint8Array, encoding?: BufferEncoding) => Buffer.from(value).toString(encoding)
        },
        zlib: {
          inflate: (value: Uint8Array) => zlibCall('inflate', value),
          deflate: (value: Uint8Array) => zlibCall('deflate', value)
        }
      },
      currentScriptInfo: { ...info, rawScript },
      version: '2.0.0',
      // 多数音源只识别 desktop / mobile，其他值会导致初始化失败。
      env: 'desktop'
    };
    const sourceConsole = Object.create(console) as Console;
    for (const level of ['log', 'info', 'warn', 'error', 'debug', 'group', 'groupCollapsed', 'groupEnd'] as const) {
      sourceConsole[level] = (...args: unknown[]) => {
        if (requestContext.getStore()) {
          if (level === 'error' || level === 'warn') {
            recordUpstream({ message: safeDiagnosticText(args.map(String).join(' ')) });
          }
          return;
        }
        const prefix = `[lx-source:${info.name || '未命名源'}#${info.digest?.slice(0, 6) || ''}]`;
        log[level.startsWith('group') ? 'info' : level](prefix, ...args);
      };
    }
    const sandbox = { lx, console: sourceConsole, setTimeout, clearTimeout, URL, URLSearchParams, TextEncoder, TextDecoder, atob, btoa };
    install(sandbox, sourceConsole);
  }

  start(): void {}
  reconcileAccountSources(): void {}
  async updateAll(): Promise<void> {}
  async stop(): Promise<void> {}

  /** 源链中是否有源提供该平台的 musicUrl 能力。 */
  supportsPlatform(platform: MusicPlatform): boolean {
    return this.sources.some((source) => source.handler && selectLxPlatform(platform, source.capabilities));
  }

  sourceNames(): string[] {
    return this.sources.map((source) => source.info.name || '未命名源');
  }

  /**
   * 换源链：按打包顺序逐个音源尝试，单个失败/超时自动换下一个；
   * allowFallback 时同一源内再逐档降音质。全部失败才抛最后一个错误。
   */
  async resolveTrackUrl(
    platform: MusicPlatform,
    id: string,
    requestedQuality?: string,
    _accountSources: readonly string[] = [],
    options: LxResolveOptions = {}
  ): Promise<TrackUrl | undefined> {
    const deadline = Date.now() + (options.chainTimeoutMs || DEFAULT_CHAIN_TIMEOUT_MS);
    const attemptTimeout = options.attemptTimeoutMs || DEFAULT_ATTEMPT_TIMEOUT_MS;
    let lastError: unknown;
    let attempted = false;

    for (const registered of this.sources) {
      if (!registered.handler) continue;
      const source = selectLxPlatform(platform, registered.capabilities);
      if (!source) continue;
      const supported = registered.capabilities[source]?.qualities || [];
      const qualities = options.allowFallback === false
        ? [getExactLxQuality(platform, requestedQuality, supported)].filter(Boolean) as LxQuality[]
        : getLxQualityCandidates(requestedQuality, supported, platform);
      if (!qualities.length) continue;
      if (Date.now() >= deadline) break;
      // 熔断中的源先跳过；但如果它是链里唯一能试的源（还没试过任何源），仍然试一次。
      if (registered.cooldownUntil > Date.now() && attempted) continue;

      for (const quality of qualities) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        attempted = true;
        const attempt = {
          source: sourceLabel(registered.info.name || '未命名源', registered.info.digest || ''),
          platform, id, quality
        };
        const startedAt = Date.now();
        const upstream: Record<string, unknown>[] = [];
        const invocation = requestContext.run(upstream, () => Promise.resolve().then(() => registered.handler!({
          source,
          action: 'musicUrl',
          info: {
            type: quality,
            musicInfo: {
              id,
              songmid: id,
              ...(platform === 'kugou' ? { hash: id } : {}),
              ...(source === 'tx' ? { strMediaMid: id } : {}),
              ...(options.musicInfo?.name ? { name: options.musicInfo.name } : {}),
              ...(options.musicInfo?.singer ? { singer: options.musicInfo.singer } : {}),
              ...(options.musicInfo?.albumName ? { albumName: options.musicInfo.albumName } : {}),
              ...(options.musicInfo?.interval ? { interval: options.musicInfo.interval } : {}),
              source,
              types: supported.map((type) => ({ type, size: null }))
            }
          }
        })));
        let timeout: ReturnType<typeof setTimeout> | undefined;
        try {
          const result = await Promise.race([
            invocation,
            new Promise<never>((_resolve, reject) => {
              timeout = setTimeout(
                () => reject(new Error('洛雪源请求超时')),
                Math.min(attemptTimeout, remaining)
              );
            })
          ]);
          const rawUrl = typeof result === 'string'
            ? result
            : result && typeof result === 'object' && typeof (result as any).url === 'string'
              ? (result as any).url
              : '';
          if (!rawUrl) throw new Error('洛雪源未返回音频地址');
          if (!await probeAudioUrl(rawUrl, Math.min(4_000, Math.max(500, deadline - Date.now())))) {
            throw new Error('洛雪源返回的地址不是可播放音频');
          }
          const resolved = trackUrl(rawUrl, quality, platform);
          registered.failures = 0;
          registered.cooldownUntil = 0;
          logLxResolution('info', '获取音频成功', { ...attempt, durationMs: Date.now() - startedAt });
          return resolved;
        } catch (error) {
          lastError = error;
          registered.failures += 1;
          if (registered.failures >= BREAKER_FAILURES) {
            registered.cooldownUntil = Date.now() + BREAKER_COOLDOWN_MS;
            registered.failures = 0;
          }
          logLxResolution('error', '获取音频失败，换下一个源', {
            ...attempt, durationMs: Date.now() - startedAt, error: diagnosticError(error), upstream
          });
        } finally {
          if (timeout) clearTimeout(timeout);
        }
      }
    }
    if (lastError) throw lastError;
    return undefined;
  }
}

export { bundledLxSource };
