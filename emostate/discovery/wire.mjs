import { createHash } from 'node:crypto'

export const MAX_BYTES = 256 * 1024
export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
export const exact = (value, keys) => value !== null && typeof value === 'object' &&
  [null, Object.prototype].includes(Object.getPrototypeOf(value)) && Reflect.ownKeys(value).length === keys.length &&
  keys.every(key => {
    const property = Object.getOwnPropertyDescriptor(value, key)
    return property?.enumerable && Object.hasOwn(property, 'value')
  })

export function frame(message) {
  const body = Buffer.from(JSON.stringify(message))
  if (!body.length || body.length > MAX_BYTES) throw Error('FRAME_SIZE')
  const size = Buffer.alloc(4)
  size.writeUInt32BE(body.length)
  return Buffer.concat([size, body])
}

// Fixed header and at most one bounded payload, including partial reads.
export function readFrames(stream, receive, fail, partialMs = 2000) {
  const header = Buffer.alloc(4)
  let part = header, offset = 0, timer, closed = false
  function stop() {
    closed = true
    clearTimeout(timer)
    stream.off('data', data)
  }
  function fault(error) { stop(); fail(error) }
  function data(chunk) {
    try {
      for (let pos = 0; pos < chunk.length && !closed;) {
        if (part === header && offset === 0) timer = setTimeout(() => fault(Error('PARTIAL_FRAME_TIMEOUT')), partialMs)
        const n = Math.min(part.length - offset, chunk.length - pos)
        chunk.copy(part, offset, pos, pos + n)
        offset += n
        pos += n
        if (offset < part.length) continue
        offset = 0
        if (part === header) {
          const length = header.readUInt32BE()
          if (!length || length > MAX_BYTES) throw Error('FRAME_SIZE')
          part = Buffer.alloc(length)
        } else {
          clearTimeout(timer)
          const message = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(part))
          part = header
          receive(message)
        }
      }
    } catch (error) { fault(error) }
  }
  stream.on('data', data)
  return stop
}
