import { promises as fs } from 'node:fs'
import { basename } from 'node:path'

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    table[n] = c >>> 0
  }
  return table
})()

function crc32(buffer) {
  let crc = 0xffffffff
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

function dosDateTime(date = new Date()) {
  const year = Math.max(1980, date.getFullYear())
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2)
  const day = (year - 1980) << 9 | ((date.getMonth() + 1) << 5) | date.getDate()
  return { time, day }
}

function u16(value) {
  const b = Buffer.allocUnsafe(2)
  b.writeUInt16LE(value & 0xffff)
  return b
}

function u32(value) {
  const b = Buffer.allocUnsafe(4)
  b.writeUInt32LE(value >>> 0)
  return b
}

/** Create a deterministic, uncompressed ZIP archive from local files. */
export async function createZipArchive(entries, outputPath) {
  const localParts = []
  const centralParts = []
  let offset = 0
  let aggregateBytes = 0
  for (const entry of entries) {
    let data
    try {
      data = await fs.readFile(entry.path)
    } catch (error) {
      if (error?.code === 'ENOENT' && entry.optional) continue
      throw error
    }
    if (data.length > 256 * 1024 * 1024) throw new Error(`log file is too large for ZIP export: ${entry.path}`)
    aggregateBytes += data.length
    if (aggregateBytes > 512 * 1024 * 1024) {
      throw new Error('combined log export exceeds the 512 MiB safety limit')
    }
    const name = Buffer.from(entry.name || basename(entry.path), 'utf8')
    const crc = crc32(data)
    const { time, day } = dosDateTime(entry.mtime ? new Date(entry.mtime) : new Date())
    const local = Buffer.concat([
      u32(0x04034b50), u16(20), u16(0x0800), u16(0), u16(time), u16(day),
      u32(crc), u32(data.length), u32(data.length), u16(name.length), u16(0), name,
    ])
    localParts.push(local, data)
    const central = Buffer.concat([
      u32(0x02014b50), u16(20), u16(20), u16(0x0800), u16(0), u16(time), u16(day),
      u32(crc), u32(data.length), u32(data.length), u16(name.length), u16(0), u16(0),
      u16(0), u16(0), u32(0), u32(offset), name,
    ])
    centralParts.push(central)
    offset += local.length + data.length
  }
  const central = Buffer.concat(centralParts)
  const end = Buffer.concat([
    u32(0x06054b50), u16(0), u16(0), u16(centralParts.length), u16(centralParts.length),
    u32(central.length), u32(offset), u16(0),
  ])
  const temp = `${outputPath}.tmp-${process.pid}-${Date.now()}`
  await fs.writeFile(temp, Buffer.concat([...localParts, central, end]), { mode: 0o600 })
  await fs.rename(temp, outputPath)
  return outputPath
}
