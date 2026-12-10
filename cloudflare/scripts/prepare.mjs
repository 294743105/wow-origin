import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareLxSource } from './prepare-lx.mjs';
import { preparePlatformModules } from './prepare-platforms.mjs';

const projectDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const generatedDirectory = path.join(projectDirectory, 'cloudflare', 'generated');

const [source, moduleCount] = await Promise.all([
  prepareLxSource({
    sourceUrls: process.env.CF_LX_SOURCE_URLS || process.env.CF_LX_SOURCE_URL || '',
    outputPath: path.join(generatedDirectory, 'lx-source.ts')
  }),
  preparePlatformModules({
    projectDirectory,
    outputPath: path.join(generatedDirectory, 'platform-modules.js')
  })
]);

console.log(`[cloudflare] 洛雪源链 (${source.sources?.length || 0}): ${source.enabled ? source.sources.map((s) => `${s.name || '未命名源'} (${s.digest.slice(0, 12)})`).join(' -> ') : '未配置'}`);
console.log(`[cloudflare] 平台模块: ${moduleCount}`);
