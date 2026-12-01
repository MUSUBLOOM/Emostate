import core from '../../emostate/index.mjs'
import { createOneBotHost } from '../../emostate/host/onebot.mjs'

const [dataDir, mode] = process.argv.slice(2)
const host = createOneBotHost({
  dataDir, ownerQQ: '700001', settings: { proactiveEnabled: false },
  modelAsk: async () => JSON.stringify({ d: { bond: 4 }, h: { trust: 3 }, t: 'synthetic' }),
})
await core.setup({ host, discovery: mode === 'enabled' ? { enabled: true } : undefined })
process.on('message', message => host.ingest(message))
process.send('ready')
