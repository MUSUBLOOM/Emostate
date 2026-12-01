import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { createStandaloneHost } from './standalone.mjs'
import { prepareDshDataDir } from '../lib/dsh-data-path.mjs'
import { resolveOwnerIdentity, bindDataOwner, privateRecordMatches } from '../lib/dsh-owner.mjs'

const commands = new Map(Object.entries({
  '编年史':'chronicle', '家':'home', '界线':'boundaries', '日记':'diary', '独处':'solo', '周记':'week',
  '情绪自检':'check', '情绪诊断':'diagnostics', '情绪重载':'reload', '情绪':'mood',
}))

export function createDshHost(ctx, options = {}, identity = resolveOwnerIdentity(ctx, options)) {
  const { dataDir } = prepareDshDataDir(options.dataDir)
  bindDataOwner(dataDir, identity)
  const model = ctx.get('model')
  const delivery = ctx.get('delivery') || ctx.get('messaging')
  const allow = agent => options.authorizeAgent?.(agent) === true
  const host = createStandaloneHost({
    ...options, dataDir, ownerQQ: identity.owner,
    modelAsk: options.modelAsk || (async request => {
      const route = options.modelRoute
      if (!route) {
        if (!model?.ask) throw new Error('DSH_MODEL_UNAVAILABLE')
        return model.ask(request)
      }
      const llm = ctx.get('llm')
      if (!llm || !route.provider || !route.model) throw new Error('DSH_MODEL_ROUTE_INVALID')
      const messages = []
      if (request.system) messages.push({ id: randomUUID(), role: 'system', source: { kind: 'system-prompt' },
        content: [{ type: 'text', text: request.system }] })
      messages.push({ id: randomUUID(), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: request.text }] })
      let text = '', finish
      for await (const chunk of llm.stream({ provider: route.provider, model: route.model, messages,
        maxTokens: request.maxTokens, signal: AbortSignal.timeout(request.timeoutMs || 60000) })) {
        if (chunk.type === 'text-delta') text += chunk.text
        if (chunk.type === 'finish') finish = chunk.reason?.kind
      }
      if (finish !== 'stop' || !text) throw new Error('DSH_MODEL_INCOMPLETE')
      return text
    }),
    deliver: async (chatId, text) => {
      if (chatId !== identity.chatId) throw new Error('EMOSTATE_OWNER_DENIED')
      const send = options.deliver || delivery?.deliver?.bind(delivery)
      if (!send) throw new Error('DSH_DELIVERY_UNAVAILABLE')
      return send(chatId, text)
    },
  })
  const base = { chatLog: host.chatLog, append: host.appendChatLog, add: host.memory.add, recall: host.memory.recall }
  try {
    const db = host.memoryStore.db
    db.exec("CREATE TABLE IF NOT EXISTS dsh_activity_receipts (session TEXT NOT NULL, message TEXT NOT NULL, committed INTEGER NOT NULL CHECK(committed IN (0,1)), PRIMARY KEY(session,message)) WITHOUT ROWID")
    const claim = db.prepare('INSERT INTO dsh_activity_receipts VALUES (?,?,0) ON CONFLICT(session,message) DO NOTHING')
    const finish = db.prepare('UPDATE dsh_activity_receipts SET committed=1 WHERE session=? AND message=? AND committed=0')
    const pending = db.prepare('SELECT session,message FROM dsh_activity_receipts WHERE committed=0 LIMIT 2').all()
    if (pending.length) {
      const file = path.join(host.dataDir(), 'state.json')
      const previous = fs.existsSync(file) && JSON.parse(fs.readFileSync(file, 'utf8')).lastDshReceipt
      if (pending.length !== 1 || previous?.session !== pending[0].session || previous?.message !== pending[0].message) {
        throw new Error('EMOSTATE_ACTIVITY_RECOVERY_REQUIRED')
      }
      finish.run(previous.session, previous.message)
    }
    host.claimActivity = (session, message, fact) => {
      db.exec('BEGIN IMMEDIATE')
      try {
        const isNew = claim.run(session, message).changes === 1
        if (isNew && fact) {
          if (!identity.permits(fact.owner, fact.chatId)) throw new Error('EMOSTATE_OWNER_DENIED')
          const result = host.memoryStore.add(fact, { inTransaction: true })
          if (result.id !== fact.id) throw new Error('EMOSTATE_FACT_ID_CONFLICT')
        }
        db.exec('COMMIT')
        return isNew
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    }
    host.finishActivity = (session, message) => {
      if (finish.run(session, message).changes !== 1) throw new Error('EMOSTATE_ACTIVITY_RECEIPT_MISSING')
    }
    host.activityCommitted = (session, message) =>
      db.prepare('SELECT committed FROM dsh_activity_receipts WHERE session=? AND message=?').get(session,message)?.committed === 1
  } catch (error) {
    host.dispose()
    host.memoryStore.close()
    throw error
  }
  host.prompt = {
    supportsTransform: false,
    transform() { throw new Error('DSH_PROMPT_TRANSFORM_UNSUPPORTED') },
  }
  host.ownerIdentity = identity
  host.allowExternalMissedFile = false
  host.chatLog = day => /^\d{4}-\d{2}-\d{2}$/.test(day)
    ? (base.chatLog(day) || []).filter(entry => privateRecordMatches(entry, identity)) : []
  host.appendChatLog = entry => {
    if (!privateRecordMatches(entry, identity)) throw new Error('EMOSTATE_UNVERIFIED_PRIVATE_LOG')
    return base.append(entry)
  }
  host.memory.add = entry => identity.permits(entry.owner ?? entry.about, entry.chatId) && base.add(entry)
  host.memory.recall = (query, opts = {}) => identity.permits(opts.owner, opts.chatId) ? base.recall(query, { ...opts, privateChatOnly: true }) : []
  // Definitions without an installed DSH service stay unavailable to agents.
  host.command = def => {
    const service = ctx.get('commands')
    if (!service || !commands.has(def.name)) return
    return service.register({
      name: 'emostate-' + commands.get(def.name), description: def.desc, recordInput: false,
      handler: async ({ agent, rawInput }) => allow(agent)
        ? { kind: 'success', text: String(await def.run(rawInput)) }
        : { kind: 'error', text: 'EMOSTATE_OWNER_DENIED' },
    })
  }
  host.tool = def => {
    const tools = ctx.get('tools')
    if (!tools) throw new Error('DSH_TOOLS_UNAVAILABLE')
    return tools.register({
      name: 'emostate_' + def.name, description: def.description,
      parameters: { type: 'object', properties: def.properties, required: def.required },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      execute: async (args, exec) => {
        if (!allow(exec?.agent)) throw new Error('EMOSTATE_OWNER_DENIED')
        return (await def.execute(args)).message
      },
    })
  }
  // Render core context and rule contributors through a single scoped prompt provider.
  host.renderOwnerContext = agent => {
    if (!allow(agent) || host.isDisposed()) return ''
    const chat = { kind: 'private', userId: identity.owner, chatId: identity.chatId }
    return [...host.contexts.map(fn => fn({ chat })), ...host.rules.map(fn => fn('private'))].filter(Boolean).join('\n')
  }
  return host
}
