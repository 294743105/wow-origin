import type { TrackUrl } from 'aduoer-wow-sdk';
import type { MusicPlatform } from './types';
import type { LxMusicInfo, LxResolveOptions } from './lx-resource/types';

/**
 * “只看可播放”过滤：列表接口返回前，用洛雪源链逐首确认能否拿到音频地址，
 * 确认拿不到的才剔除。检查结果带缓存；预算内没查完的歌曲保留（未知 ≠ 不可播），
 * 避免一次慢检查把整个列表清空——这正是之前“音乐很少”的原因之一。
 */

export interface PlayableOptions {
  enabled: boolean;
  maxChecks: number;
  budgetMs: number;
  concurrency: number;
  probeTimeoutMs: number;
  probe: boolean;
}

export const DEFAULT_PLAYABLE_OPTIONS: PlayableOptions = {
  enabled: false,
  maxChecks: 12,
  budgetMs: 4_000,
  concurrency: 2,
  probeTimeoutMs: 6_000,
  probe: true
};

export interface PlayableResolver {
  resolveTrackUrl(
    platform: MusicPlatform,
    id: string,
    quality?: string,
    accountSources?: readonly string[],
    options?: LxResolveOptions
  ): Promise<TrackUrl | undefined>;
  supportsPlatform?(platform: MusicPlatform): boolean;
}

export interface PlayableTrackLike {
  id: string;
  title?: string;
  artists?: Array<{ name?: string }>;
  album?: { name?: string };
  durationMs?: number;
}

const OK_TTL_MS = 6 * 60 * 60_000;
const BAD_TTL_MS = 2 * 60_000;
const MAX_ENTRIES = 20_000;
const MIN_AUDIO_BYTES = 150_000;

const cache = new Map<string, { ok: boolean; expiresAt: number }>();
const musicInfoCache = new Map<string, LxMusicInfo>();

/** 列表/搜索时顺手记住歌名歌手，播放时聚合音源可直接同名换源，不必再查详情。 */
export function rememberTrackMusicInfo(platform: MusicPlatform, track: PlayableTrackLike): void {
  const info = trackMusicInfo(track);
  if (!info) return;
  if (musicInfoCache.size >= MAX_ENTRIES) musicInfoCache.delete(musicInfoCache.keys().next().value as string);
  musicInfoCache.set(`${platform}:${track.id}`, info);
}

export function lookupTrackMusicInfo(platform: MusicPlatform, id: string): LxMusicInfo | undefined {
  return musicInfoCache.get(`${platform}:${id}`);
}
const inflight = new Map<string, Promise<boolean>>();
let active = 0;
const waiters: Array<() => void> = [];

function remember(key: string, ok: boolean, ttl: number): void {
  if (cache.size >= MAX_ENTRIES) {
    const now = Date.now();
    for (const [k, v] of cache) if (v.expiresAt <= now) cache.delete(k);
    if (cache.size >= MAX_ENTRIES) cache.delete(cache.keys().next().value as string);
  }
  cache.set(key, { ok, expiresAt: Date.now() + ttl });
}

async function acquire(limit: number): Promise<void> {
  if (active < limit) {
    active += 1;
    return;
  }
  await new Promise<void>((resolve) => waiters.push(resolve));
}

function release(): void {
  const next = waiters.shift();
  if (next) next();
  else active -= 1;
}

export function trackMusicInfo(track: PlayableTrackLike | undefined): LxMusicInfo | undefined {
  if (!track?.title) return undefined;
  const singer = (track.artists || []).map((a) => a?.name).filter(Boolean).join('、');
  const sec = Math.round((track.durationMs || 0) / 1000);
  return {
    name: track.title,
    ...(singer ? { singer } : {}),
    ...(track.album?.name ? { albumName: track.album.name } : {}),
    ...(sec > 0 ? { interval: `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}` } : {})
  };
}

async function probeAudio(url: string, timeoutMs: number, info?: { note?: string }): Promise<boolean> {
  try {
    if (new URL(url).hostname.endsWith('qqmusic.qq.com')) {
      if (info) info.note = 'QQ CDN 地址跳过探活（签名地址）';
      return true;
    }
  } catch { return false; }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      headers: { Range: 'bytes=0-1' },
      redirect: 'follow',
      signal: controller.signal
    });
    void response.body?.cancel().catch(() => undefined);
    const type = (response.headers.get('content-type') || '').toLowerCase();
    const range = /\/(\d+)$/.exec(response.headers.get('content-range') || '');
    const total = range ? Number(range[1]) : Number(response.headers.get('content-length') || 0);
    if (info) info.note = `HTTP ${response.status} ${type} ${total} bytes`;
    if (response.status !== 200 && response.status !== 206) return false;
    if (type.startsWith('text/') || type.includes('json') || type.includes('html')) return false;
    return !(total > 0 && total < MIN_AUDIO_BYTES);
  } catch (error) {
    if (info) info.note = String((error as Error)?.message || error);
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export class PlayableChecker {
  constructor(
    private readonly platform: MusicPlatform,
    private readonly resolver: PlayableResolver,
    private readonly options: PlayableOptions
  ) {}

  /** 当前洛雪源链是否能解析该平台；不能时不做过滤，避免把整个列表清空。 */
  get available(): boolean {
    return typeof this.resolver.supportsPlatform === 'function'
      && this.resolver.supportsPlatform(this.platform);
  }

  cached(id: string): boolean | undefined {
    const entry = cache.get(`${this.platform}:${id}`);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      cache.delete(`${this.platform}:${id}`);
      return undefined;
    }
    return entry.ok;
  }

  check(track: PlayableTrackLike): Promise<boolean> {
    const key = `${this.platform}:${track.id}`;
    const running = inflight.get(key);
    if (running) return running;
    const job = (async () => {
      await acquire(this.options.concurrency);
      try {
        const result = await this.resolver.resolveTrackUrl(this.platform, track.id, 'standard', [], {
          allowFallback: true,
          musicInfo: trackMusicInfo(track),
          chainTimeoutMs: 12_000,
          attemptTimeoutMs: 5_000
        });
        if (!result?.url) {
          remember(key, false, BAD_TTL_MS);
          return false;
        }
        const ok = this.options.probe
          ? await probeAudio(result.url, this.options.probeTimeoutMs)
          : true;
        remember(key, ok, ok ? OK_TTL_MS : BAD_TTL_MS);
        return ok;
      } catch {
        // 限流/超时等错误不等于不可播：不缓存，列表里先保留，播放时源链还会再试。
        return false;
      } finally {
        release();
        inflight.delete(key);
      }
    })();
    inflight.set(key, job);
    return job;
  }

  /** 管理员诊断：绕过缓存，返回检查过程的详细结果。 */
  async diagnose(id: string, musicInfo?: LxMusicInfo): Promise<{ id: string; playable: boolean; reason: string; ms: number }> {
    const startedAt = Date.now();
    const done = (playable: boolean, reason: string) => ({ id, playable, reason, ms: Date.now() - startedAt });
    try {
      const result = await this.resolver.resolveTrackUrl(this.platform, id, 'standard', [], {
        allowFallback: true,
        musicInfo,
        chainTimeoutMs: 30_000,
        attemptTimeoutMs: 8_000
      });
      if (!result?.url) return done(false, '洛雪源链没有返回音频地址');
      const info: { note?: string } = {};
      const ok = this.options.probe
        ? await probeAudio(result.url, this.options.probeTimeoutMs, info)
        : true;
      if (ok) remember(`${this.platform}:${id}`, true, OK_TTL_MS);
      return done(ok, `${ok ? '可播放' : '地址无法播放'} (${new URL(result.url).host}; ${info.note})`);
    } catch (error) {
      return done(false, String((error as Error)?.message || error).slice(0, 300));
    }
  }

  /**
   * 保持原有顺序，只剔除确认不可播放的歌曲。
   * 预算内没查完 / 超出单次检查上限的歌曲保留，下次请求会命中缓存继续收敛。
   */
  async filter<T extends PlayableTrackLike>(tracks: T[]): Promise<T[]> {
    if (!tracks.length) return [];
    const pending: Array<Promise<boolean>> = [];
    let fresh = 0;
    for (const track of tracks) {
      rememberTrackMusicInfo(this.platform, track);
      if (this.cached(track.id) !== undefined) continue;
      if (fresh >= this.options.maxChecks && !inflight.has(`${this.platform}:${track.id}`)) continue;
      fresh += 1;
      pending.push(this.check(track));
    }
    if (pending.length) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.all(pending),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, this.options.budgetMs);
        })
      ]);
      if (timer) clearTimeout(timer);
    }
    const kept = tracks.filter((track) => this.cached(track.id) !== false);
    console.log(`[playable] ${this.platform}: 保留 ${kept.length}/${tracks.length} 首，本次新检查 ${fresh} 首`);
    return kept;
  }
}

const ARRAY_METHODS = ['getNewTracks', 'getSimilarTracks', 'getDailyTracks', 'getRoamTracks'] as const;
const PAGE_METHODS = ['searchTracks', 'getArtistTracks'] as const;
const DETAIL_METHODS = ['getPlaylistDetail', 'getToplistTracks', 'getAlbumDetail', 'getArtistDetail'] as const;

export function applyPlayableMode(adapter: any, checker: PlayableChecker, ownPlaylistIds?: Set<string>): void {
  const wrap = (name: string, transform: (result: any, args: any[]) => Promise<any>) => {
    const original = adapter[name];
    if (typeof original !== 'function') return;
    adapter[name] = async (...args: any[]) => transform(await original.apply(adapter, args), args);
  };
  for (const name of ARRAY_METHODS) {
    wrap(name, async (result) => (Array.isArray(result) ? checker.filter(result) : result));
  }
  for (const name of PAGE_METHODS) {
    wrap(name, async (result) => (
      result && Array.isArray(result.items) ? { ...result, items: await checker.filter(result.items) } : result
    ));
  }
  for (const name of DETAIL_METHODS) {
    wrap(name, async (result, args) => {
      if (!result || !Array.isArray(result.tracks)) return result;
      if (name === 'getPlaylistDetail' && ownPlaylistIds?.has(String(args[0]))) return result;
      return { ...result, tracks: await checker.filter(result.tracks) };
    });
  }
}
