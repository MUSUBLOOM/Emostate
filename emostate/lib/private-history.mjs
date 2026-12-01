// Older Aurabot bot records lack a sender id. Only their time is used for waiting.
export function ownerPrivateRecord(row, owner) {
  if (!owner || row?.chatId !== 'private:' + owner || (row.owner !== undefined && row.owner !== owner)) return false
  if (row.who === 'bot' && !row.uid) return true
  return String(row.uid || '') === owner
}

export function visibleChatHistory(logs, owner) {
  const rows = Array.isArray(logs) ? logs : Object.values(logs || {}).flat()
  return rows.filter(row => /^group:[^:]+$/.test(row?.chatId || '') || ownerPrivateRecord(row, owner))
}
