jest.mock('../../cloudflare/generated/lx-source', () => {
  const makeSource = (behaviour) => ({ lx }) => {
    lx.on(lx.EVENT_NAMES.request, async ({ source, info }) => behaviour(source, info))
    lx.send(lx.EVENT_NAMES.inited, { sources: {
      tx: { actions: ['musicUrl'], qualitys: ['128k', '320k'] },
      wy: { actions: ['musicUrl'], qualitys: ['128k', '320k'] }
    } })
  }
  const installers = [
    // 第一条源：没有歌名歌手就失败（聚合音源的典型行为）
    makeSource(async (_source, info) => {
      if (!info.musicInfo.name) throw new Error('需要歌曲名')
      return `https://audio.test/first/${info.type}`
    }),
    // 第二条源：320k 失败、128k 成功
    makeSource(async (_source, info) => {
      if (info.type === '320k') throw new Error('320k unavailable')
      return { url: `https://audio.test/second/${info.type}` }
    })
  ]
  return {
    bundledLxSource: { enabled: true, name: '源一', digest: 'a'.repeat(64) },
    bundledLxSources: [
      { enabled: true, name: '源一', digest: 'a'.repeat(64) },
      { enabled: true, name: '源二', digest: 'b'.repeat(64) }
    ],
    bundledLxRawScripts: ['', ''],
    bundledLxInstallers: installers,
    installBundledLxSource: installers[0]
  }
}, { virtual: true })

const { CloudflareLxSourceManager } = require('../../cloudflare/lx-manager')

test('源链自动换源：第一条失败后用第二条，并透传歌名歌手', async () => {
  const manager = new CloudflareLxSourceManager()
  expect(manager.sourceNames()).toEqual(['源一', '源二'])
  expect(manager.supportsPlatform('qq')).toBe(true)
  expect(manager.supportsPlatform('kugou')).toBe(false)

  // 无元数据：源一失败，换源二；allowFallback 时源二内降到 128k
  await expect(manager.resolveTrackUrl('qq', 'track', 'exhigh', [], { allowFallback: true }))
    .resolves.toMatchObject({ url: 'https://audio.test/second/128k', quality: 'standard' })

  // 有元数据：源一直接成功
  await expect(manager.resolveTrackUrl('netease', '123', 'exhigh', [], {
    allowFallback: false,
    musicInfo: { name: '晴天', singer: '周杰伦' }
  })).resolves.toMatchObject({ url: 'https://audio.test/first/320k', quality: 'exhigh' })
})
