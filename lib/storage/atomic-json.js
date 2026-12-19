// 原子 JSON 读写：写入用「同目录临时文件 + rename」，读回带内容哈希。
// 不创建父目录之外的任何东西；调用方负责目录存在。
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import path from 'node:path'

export function sha256(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex')
}

/** 稳定序列化：字段顺序由 JSON.stringify 决定，但保证尾随换行一致。 */
export function encodeJson(value) {
  return `${JSON.stringify(value, null, 2)}\n`
}

/**
 * 读一个 JSON 文件，返回原文、解析结果与内容哈希。
 * @param {string} file 绝对路径
 */
export async function readJsonSnapshot(file) {
  const text = await readFile(file, 'utf8')
  return { file, text, json: JSON.parse(text), hash: sha256(text) }
}

/**
 * 原子写 JSON：临时文件写在同目录，fsync 后 rename 覆盖。
 * @param {string} file 绝对路径
 * @param {unknown} value 要写入的 JSON
 * @param {{ ensureDir?: boolean }} [options]
 * @returns {Promise<{ hash: string, bytes: number }>}
 */
export async function writeJsonAtomic(file, value, options = {}) {
  return writeTextAtomic(file, encodeJson(value), { ensureDir: Boolean(options.ensureDir) })
}

/** 仅文件缺失返回 null，读取失败不能误判为允许新建。 */
export async function fileHashOrNull(file) {
  try {
    return sha256(await readFile(file, 'utf8'))
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
    return null
  }
}

/** 原子写纯文本（章节正文用）。 */
export async function writeTextAtomic(file, text, options = {}) {
  const dir = path.dirname(file)
  if (options.ensureDir !== false) await mkdir(dir, { recursive: true })
  const body = String(text)
  const tmp = path.join(dir, '.' + path.basename(file) + '.' + randomUUID() + '.tmp')
  const handle = await open(tmp, 'wx')
  try {
    try {
      await handle.writeFile(body, 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    // Windows 上并发读者可能短暂占用文件，每次重试前都须重新核对目标。
    for (let attempt = 0; ; attempt++) {
      if (options.beforeReplace) await options.beforeReplace()
      try {
        await rename(tmp, file)
        break
      } catch (error) {
        if (process.platform !== 'win32' || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code) || attempt >= 4) throw error
        await new Promise(resolve => setTimeout(resolve, 10 * 2 ** attempt))
      }
    }
  } catch (error) {
    await unlink(tmp).catch(() => {})
    throw error
  }
  await syncDir(dir)
  return { hash: sha256(body), bytes: Buffer.byteLength(body) }
}

/** 目录项落盘；Windows 上打开目录可能失败，忽略即可。 */
async function syncDir(dir) {
  try {
    const handle = await open(dir, 'r')
    try { await handle.sync() } finally { await handle.close() }
  } catch {
    // 平台不支持目录 fsync
  }
}
