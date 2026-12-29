import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

export function atomicWriteText(file, text) {
  const dir = path.dirname(file)
  ensureDir(dir)
  const temp = path.join(dir, `.${path.basename(file)}.${process.pid}.${randomUUID()}.tmp`)
  let fd
  try {
    fd = fs.openSync(temp, 'wx')
    fs.writeFileSync(fd, text, 'utf8')
    fs.fsyncSync(fd)
    fs.closeSync(fd)
    fd = undefined
    fs.renameSync(temp, file)
  } catch (error) {
    try {
      if (fd !== undefined) fs.closeSync(fd)
    } catch {}
    try { fs.rmSync(temp, { force: true }) } catch {}
    throw error
  }
}

export function atomicWriteJson(file, value) {
  atomicWriteText(file, `${JSON.stringify(value, null, 2)}\n`)
}

export function readJsonIfExists(file) {
  try {
    return { exists: true, value: JSON.parse(fs.readFileSync(file, 'utf8')) }
  } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false, value: null }
    throw error
  }
}
