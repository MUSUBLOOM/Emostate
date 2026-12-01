import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import core, { blank } from '../emostate/index.mjs'
import { createStandaloneHost } from '../emostate/host/standalone.mjs'
import { createAgent, createHttpModel } from '../standalone/agent.mjs'

const owner = '700042'
const message = '今天想聊聊。'
const notes = ['较早的私有记忆', '最近的私有记忆']
const thoughts = ['较早的独处念头', '最近的独处念头']
const header = '你现在的状态（事实，不是台词）：'
const count = (text, phrase) => text.split(phrase).length - 1

test('Standalone sends the owner the load-limited private state and preserves the group transform', async t => {
  const now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'emostate-http-context-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const requests = []
  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ choices: [{ message: { content: '合成回复' } }] }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => {
    server.closeAllConnections()
    server.close(resolve)
  }))
  const modelAsk = createHttpModel({ url: 'http://127.0.0.1:' + server.address().port })
  const base = {
    ...blank(), decayAt: now, lastSeen: now, nextSoloAt: now + 3600000,
    ownerBinding: createHash('sha256').update('SINGLE_OWNER_MODE\0' + owner).digest('hex'),
    hormones: { load: 3, trust: 1, drive: 1, steady: 1 },
    memoryNotes: notes.map((text, index) => ({ at: now - (2 - index) * 1000, text })),
    thoughts: thoughts.map((text, index) => ({ at: now - (2 - index) * 1000, text, solo: true })),
  }

  async function capture(label, historicalLoad, group = false) {
    const dataDir = path.join(root, label)
    await fs.mkdir(dataDir)
    const loadHistory = Array.from({ length: 8 }, (_, index) => ({
      at: now - 1000 * (8 - index), v: historicalLoad,
    }))
    await fs.writeFile(path.join(dataDir, 'state.json'), JSON.stringify({ ...base, loadHistory }))
    const sent = []
    const host = createStandaloneHost({
      dataDir, ownerQQ: owner, modelAsk, drainOnDispose: true,
      deliver: async (chatId, reply) => { sent.push({ chatId, reply }); return { failed: 0 } },
    })
    const agent = createAgent(host, { modelAsk })
    try {
      await core.setup({ host })
      agent.start()
      const chatId = group ? 'group:700099' : 'private:' + owner
      const before = requests.length
      const event = { owner: true, userId: owner, chatId, messageId: 'synthetic-owner-message', text: message }
      assert.equal(await agent.handle(event), '合成回复')
      assert.deepEqual(sent, [{ chatId, reply: '合成回复' }])
      assert.equal(requests.length, before + 1)
      const { messages } = requests[before]
      await agent.handle({ ...event, owner: false, userId: '700043', chatId: 'private:700043' })
      await agent.handle({ ...event, userId: '700043' })
      assert.equal(requests.length, before + 1, 'non-owner inputs never enter the real model request')
      return messages
    } finally {
      await agent.stop()
      host.dispose()
      await host.drain()
    }
  }

  const high = await capture('high', 1)
  const low = await capture('low', 5)
  const group = await capture('group', 1, true)
  const text = messages => messages.map(item => item.content).join('\n')
  for (const messages of [high, low]) {
    assert.equal(count(text(messages), header), 1, 'the registered private context reaches the actual HTTP model once')
    assert.equal(count(text(messages), message), 1)
  }
  const highMemory = '你记得：' + notes[1]
  const highThought = '你一个人时想过：' + thoughts[1]
  const lowMemory = '你记得：' + notes.join(' / ')
  const lowThought = '你一个人时想过：' + thoughts.join(' / ')
  for (const section of [highMemory, highThought]) assert.equal(count(text(high), section), 1, section)
  for (const section of [lowMemory, lowThought]) assert.equal(count(text(low), section), 1, section)
  assert.equal(count(text(high), notes[0]), 0)
  assert.equal(count(text(high), thoughts[0]), 0)
  assert.deepEqual(low.map(item => ({
    ...item, content: item.content.replace(lowMemory, highMemory).replace(lowThought, highThought),
  })), high, 'only the older note and older solo thought change between private HTTP requests')
  for (const phrase of [header, ...notes, ...thoughts]) assert.equal(count(text(group), phrase), 0)
  assert.ok(text(group).includes('当前发言人是主人（' + owner + '）。'), 'group speaker transform still reaches the HTTP model')
  assert.equal(count(text(group), message), 1)
})
