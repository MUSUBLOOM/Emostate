import fs from 'node:fs';import path from 'node:path';import {createChallenge,approveEnrollment} from './lib/owner-enrollment.mjs';import {resolveOwnerIdentity} from './lib/dsh-owner.mjs';import {prepareDshDataDir} from './lib/dsh-data-path.mjs';
import {applyActive} from './dsh-plugin.mjs';
export async function apply(ctx, profile = {}) {
  const identity = resolveOwnerIdentity(ctx, profile)
  const envDir = process.env.EMOSTATE_DATA_DIR?.trim(); const profileDir = profile.dataDir?.trim()
  const { dataDir } = prepareDshDataDir(profileDir || envDir, { mapPath: process.env.EMOSTATE_IDENTITY_MAP, hookLog: process.env.EMOSTATE_HOOK_LOG })
  const mapPath = path.join(dataDir, 'identities.json')
  const read = () => { try { return JSON.parse(fs.readFileSync(mapPath, 'utf8')) } catch { return null } }
  const map = read(); if (map && Object.values(map).some(r => identity.permits(r?.owner, r?.chatId))) return applyActive(ctx, profile)
  const c = createChallenge(dataDir, identity.owner)
  const approvalPath = path.join(dataDir, 'enrollment-approval.json')
  let activeOff = null, disposed = false
  console.log(JSON.stringify({ status: 'EMOSTATE_OWNER_ENROLLMENT_PENDING', dataDir, challenge: c.file, approval: approvalPath }))
  const off = ctx.on('agent/inbox/claimed', async payload => {
    if (disposed || activeOff) return
    const agent = payload?.agent; const sid = String(agent?.session?.id || '')
    if (!sid || ctx.get('agents')?.get?.(sid) !== agent) return
    try { fs.appendFileSync(path.join(dataDir, 'enrollment-candidates.ndjson'), JSON.stringify({ at: Date.now(), sessionId: sid }) + '\n') } catch {}
    let a; try { a = JSON.parse(fs.readFileSync(approvalPath, 'utf8')) } catch { return }
    if (a.decision !== 'APPROVE' || a.sessionId !== sid || a.token !== c.token || String(a.owner) !== identity.owner) return
    try {
      approveEnrollment({ dataDir, sessionId: sid, token: c.token, agent, registry: ctx.get('agents'), ownerQQ: identity.owner })
      activeOff = await applyActive(ctx, profile)
      try { off?.() } catch {}
      disposed = true
    } catch (e) { console.error('EMOSTATE_ENROLLMENT_FAILED', e.message) }
  })
  return () => { disposed = true; try { off?.() } catch {} ; try { activeOff?.() } catch {} }
}




