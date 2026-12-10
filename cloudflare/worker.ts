import http from 'node:http';
import { handleAsNodeRequest } from 'cloudflare:node';
import { DurableObject } from 'cloudflare:workers';
import { platformModules } from './generated/platform-modules.js';
import { DurableObjectAccountStore } from './account-store';
import { CloudflareLxSourceManager } from './lx-manager';
import { DEFAULT_PLAYABLE_OPTIONS, type PlayableOptions } from '../src/playable';

(globalThis as any).__wowPlatformModules__ = platformModules;

const ASSET_PATHS = new Set(['/', '/login', '/app.js', '/styles.css']);

export interface Env {
  ADMIN_MANAGEMENT_PASSWORD?: string;
  ALLOW_DOWNLOAD?: string;
  LX_PLAYABLE_ONLY?: string;
  LX_PLAYABLE_PROBE?: string;
  LX_PLAYABLE_MAX_CHECKS?: string;
  LX_PLAYABLE_BUDGET_MS?: string;
  LX_PLAYABLE_CONCURRENCY?: string;
  ORIGIN: DurableObjectNamespace<OriginDurableObject>;
  ASSETS: Fetcher;
}

function playableOptions(env: Env): PlayableOptions {
  const number = (value: string | undefined, fallback: number, min: number, max: number): number => {
    const parsed = Number(value);
    return Number.isFinite(parsed) && value !== undefined && value !== ''
      ? Math.min(Math.max(Math.trunc(parsed), min), max)
      : fallback;
  };
  return {
    ...DEFAULT_PLAYABLE_OPTIONS,
    enabled: String(env.LX_PLAYABLE_ONLY ?? 'true').toLowerCase() !== 'false',
    probe: String(env.LX_PLAYABLE_PROBE ?? 'true').toLowerCase() !== 'false',
    maxChecks: number(env.LX_PLAYABLE_MAX_CHECKS, DEFAULT_PLAYABLE_OPTIONS.maxChecks, 1, 500),
    budgetMs: number(env.LX_PLAYABLE_BUDGET_MS, DEFAULT_PLAYABLE_OPTIONS.budgetMs, 1_000, 60_000),
    concurrency: number(env.LX_PLAYABLE_CONCURRENCY, DEFAULT_PLAYABLE_OPTIONS.concurrency, 1, 20)
  };
}

export class OriginDurableObject extends DurableObject<Env> {
  private readonly ready: Promise<number>;
  private app: any;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ready = ctx.blockConcurrencyWhile(async () => {
      const [{ createApp }] = await Promise.all([import('../src/app')]);
      const accountStore = new DurableObjectAccountStore(ctx.storage.sql as any);
      const lxSourceManager = new CloudflareLxSourceManager();
      this.app = await createApp({
        adminManagementPassword: env.ADMIN_MANAGEMENT_PASSWORD ?? '',
        allowDownload: env.ALLOW_DOWNLOAD === 'true',
        playable: playableOptions(env),
        accountStore,
        lxSourceManager,
        cloudflare: true,
        serveStatic: false,
        preload: false
      });
      return await new Promise<number>((resolve, reject) => {
        const server = http.createServer(this.app);
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
          server.off('error', reject);
          const address = server.address();
          if (!address || typeof address === 'string') {
            reject(new Error('Cloudflare internal HTTP server did not expose a port'));
            return;
          }
          resolve(address.port);
        });
      });
    });
  }

  async fetch(request: Request): Promise<Response> {
    const port = await this.ready;
    return handleAsNodeRequest(port, request, this.env);
  }

  async refreshLogins(): Promise<void> {
    await this.ready;
    await this.app.loginRefreshScheduler?.runNow();
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if ((request.method === 'GET' || request.method === 'HEAD') && ASSET_PATHS.has(url.pathname)) {
      const assetUrl = new URL(url.pathname === '/login' ? '/' : url.pathname, url);
      return env.ASSETS.fetch(new Request(assetUrl, request));
    }
    return env.ORIGIN.getByName('primary').fetch(request);
  },

  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(env.ORIGIN.getByName('primary').refreshLogins());
  }
} satisfies ExportedHandler<Env>;
