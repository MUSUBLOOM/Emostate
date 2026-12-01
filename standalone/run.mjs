import { createStandaloneHost } from '../emostate/host/standalone.mjs'
import { createOneBotHost } from '../emostate/host/onebot.mjs'
import { createAgent, createHttpModel } from './agent.mjs'
import { resolveOwnerIdentity } from '../emostate/lib/dsh-owner.mjs'
import { setupWithDiscovery } from '../emostate/discovery/setup.mjs'
import core from '../emostate/index.mjs'
import path from 'node:path'
import http from 'node:http'

const dataDir = path.resolve(process.argv[2] || process.env.EMOSTATE_DATA_DIR || 'data')
if (process.env.EMOSTATE_DATA_DIR && path.relative(dataDir, path.resolve(process.env.EMOSTATE_DATA_DIR)) !== '') {
  throw new Error('EMOSTATE_DATA_DIR_CONFLICT')
}
const modelUrl = String(process.env.EMOSTATE_MODEL_URL || '')
const onebotUrl = String(process.env.EMOSTATE_ONEBOT_URL || '')
const ownerQQ = resolveOwnerIdentity().owner
const observation = process.env.EMOSTATE_DISCOVERY || '0'
if (!['0', '1'].includes(observation)) throw new Error('EMOSTATE_DISCOVERY_EXPECTS_0_OR_1')
const modelAsk = modelUrl
  ? createHttpModel({ url: modelUrl, apiKey: process.env.EMOSTATE_MODEL_KEY || '', model: process.env.EMOSTATE_MODEL_NAME || 'local' })
  : async () => { throw Object.assign(new Error('EMOSTATE_MODEL_URL is not configured'), { code: 'MODEL_UNAVAILABLE' }) }

const host = onebotUrl
  ? createOneBotHost({
      baseUrl: onebotUrl,
      wsUrl: process.env.EMOSTATE_ONEBOT_WS || '',
      token: process.env.EMOSTATE_ONEBOT_TOKEN || '',
      selfId: process.env.EMOSTATE_SELF_ID || '',
      ownerQQ,
      dataDir,
      modelAsk,
      drainOnDispose: true,
    })
  : createStandaloneHost({
      dataDir,
      ownerQQ,
      consoleLog: true,
      drainOnDispose: true,
      modelAsk,
      deliver: async () => { throw Object.assign(new Error('EMOSTATE_ONEBOT_URL is not configured'), { code: 'DELIVERY_UNAVAILABLE' }) },
    })

const agent = onebotUrl && modelUrl ? createAgent(host, { modelAsk, journalPath: path.join(dataDir, 'journal.jsonl') }) : null
const controlPort = Number(process.env.EMOSTATE_CONTROL_PORT || 0)
const controlToken = String(process.env.EMOSTATE_CONTROL_TOKEN || '')
let control = null
let keepAlive
let closing = false
async function close() {
  if (closing) return
  closing = true
  clearInterval(keepAlive)
  control?.close()
  try { await agent?.stop() } finally { host.dispose(); await host.drain() }
  console.log(JSON.stringify({ status: 'STOPPED', dataDir }))
}
async function startControl() {
  if (!controlPort) return
  control = http.createServer((req, res) => {
    let url
    try { url = new URL(req.url || '/', 'http://127.0.0.1') }
    catch { res.writeHead(400); res.end(); return }
    if (url.pathname !== '/shutdown' || !controlToken || url.searchParams.get('token') !== controlToken) {
      res.writeHead(403); res.end('forbidden'); return
    }
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ status: 'STOPPING' }))
    setImmediate(close)
  })
  await new Promise((resolve, reject) => {
    control.once('error', reject)
    control.listen(controlPort, '127.0.0.1', resolve)
  })
}
try {
  await setupWithDiscovery(core, host, { enabled: observation === '1' })
  agent?.start()
  await host.start()
  await startControl()
  keepAlive = setInterval(() => {}, 1 << 30)
  console.log(JSON.stringify({ status: 'STARTED', dataDir, pid: process.pid, model: Boolean(modelUrl), onebot: Boolean(onebotUrl), agent: Boolean(agent), discovery: observation === '1' }))
  process.once('SIGINT', close)
  process.once('SIGTERM', close)
  process.once('beforeExit', close)
} catch (error) {
  process.exitCode = 1
  const detail = String(error?.message ?? '')
  console.error(/^(?:EMOSTATE|OBSERVATION)_[A-Z_]+$/.test(detail) ? detail : 'EMOSTATE_STARTUP_FAILED')
  await close()
}
