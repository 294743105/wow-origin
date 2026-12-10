import type { TrackUrl } from 'aduoer-wow-sdk';
import type { MusicPlatform } from '../types';
import type { RequestContext } from '../../core/RequestContext';

export const LX_SOURCE_ENV_KEYS = [
  'LX_SOURCE_URL',
  'LX_SOURCE_URL0',
  'LX_SOURCE_URL1',
  'LX_SOURCE_URL2',
  'LX_SOURCE_URL3',
  'LX_SOURCE_URL4',
  'LX_SOURCE_URL5',
  'LX_SOURCE_URL6',
  'LX_SOURCE_URL7',
  'LX_SOURCE_URL8',
  'LX_SOURCE_URL9'
] as const;

export const LX_QUALITIES = ['128k', '320k', 'flac', 'flac24bit', 'hires', 'atmos', 'master'] as const;

export type LxQuality = typeof LX_QUALITIES[number];
export type LxPlatform = 'tx' | 'wy' | 'kg' | 'kugou' | 'kw';
export type LxLogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LxSourceConfig {
  url: string;
  hash: string;
  order: number;
}

export interface LxScriptInfo {
  name: string;
  description: string;
  version: string;
  author: string;
  homepage: string;
}

export interface LxPlatformCapability {
  actions: string[];
  qualities: LxQuality[];
}

export interface LxSourceCapabilities {
  tx?: LxPlatformCapability;
  wy?: LxPlatformCapability;
  kg?: LxPlatformCapability;
  kugou?: LxPlatformCapability;
  kw?: LxPlatformCapability;
}

/** 同名同歌手换源（聚合音源）需要的歌曲元数据；只有 id 时这类源会直接失败。 */
export interface LxMusicInfo {
  name?: string;
  singer?: string;
  albumName?: string;
  /** mm:ss */
  interval?: string;
}

export interface LxResolveOptions {
  allowFallback?: boolean;
  musicInfo?: LxMusicInfo;
  /** 整条换源链的总预算（毫秒）。 */
  chainTimeoutMs?: number;
  /** 单个音源一次尝试的超时（毫秒）。 */
  attemptTimeoutMs?: number;
}

export interface LxWorkerInitialization {
  sourceInfo: LxScriptInfo;
  capabilities: LxSourceCapabilities;
}

export interface LxWorkerInvocation {
  context?: RequestContext;
  source: LxPlatform;
  quality: LxQuality;
  musicInfo: Record<string, unknown>;
  timeoutMs: number;
}

export interface LxRuntimeExit {
  expected: boolean;
  error?: Error;
}

export interface LxTrackUrlResolver {
  resolveTrackUrl(
    platform: MusicPlatform,
    id: string,
    quality?: string,
    accountSources?: readonly string[],
    options?: LxResolveOptions
  ): Promise<TrackUrl | undefined>;
}

export interface LxSourceLifecycle {
  start(): void;
  updateAll(): Promise<void>;
  stop(): Promise<void>;
}
