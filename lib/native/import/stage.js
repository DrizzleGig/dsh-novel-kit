// 导入期间只改批次内的临时副本。发布前以读入时的哈希核对每个目标。
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { isUtf8 } from 'node:buffer'
import { sha256, writeJsonAtomic } from '../../storage/atomic-json.js'
import { commitTransaction, planTransaction, rollbackTransaction } from '../../storage/transaction.js'
import { projectSettingsFile } from '../../engine/settings.js'
import { booksIndexFile, bookRecordFile, decisionsFile, memoryFile, mediaFile, bodyDir } from '../store.js'

async function readText(file) {
  const bytes = await readFile(file)
  if (!isUtf8(bytes)) throw new Error('导入事务只支持 UTF-8 文本，请先转换：' + file)
  return bytes.toString('utf8')
}

async function collectChanges(stage, root, before, current = stage) {
  const changes = []
  for (const entry of await readdir(current, { withFileTypes: true })) {
    const file = path.join(current, entry.name)
    if (entry.isDirectory()) {
      changes.push(...await collectChanges(stage, root, before, file))
      continue
    }
    if (!entry.isFile()) throw new Error('暂存目录含非常规文件')
    const target = path.join(root, path.relative(stage, file))
    const beforeHash = before.get(target) ?? null
    const after = await readText(file)
    if (sha256(after) !== beforeHash) changes.push({ path: target, beforeHash, after })
  }
  return changes
}

export async function stageImport({ root, batchDir, batchId, book, existingBook, body, replace, operationId }, prepare) {
  const stage = await mkdtemp(path.join(batchDir, 'stage-'))
  const before = new Map()
  const journalFile = path.join(batchDir, 'journal.json')
  const txId = 'tx-' + batchId
  const journal = { schemaVersion: 1, batchId, book, operationId, txId, status: 'importing', startedAt: new Date().toISOString() }
  async function seed(file, copy = true) {
    let text
    try { text = await readText(file) } catch (error) {
      if (error.code === 'ENOENT') return
      throw error
    }
    before.set(file, sha256(text))
    if (copy) {
      const target = path.join(stage, path.relative(root, file))
      await mkdir(path.dirname(target), { recursive: true })
      await writeFile(target, text)
    }
  }
  let planned = false
  try {
    await seed(booksIndexFile(root))
    await seed(projectSettingsFile(root, book))
    if (existingBook) {
      const id = existingBook.bookId
      for (const locate of [bookRecordFile, decisionsFile, memoryFile, mediaFile]) await seed(locate(root, id))
      if (replace) {
        for (const item of body) await seed(path.join(bodyDir(root, id), item.name), false)
      }
    }
    const manifest = await prepare(stage)
    journal.newBook = !existingBook
    journal.bookId = manifest.bookId
    journal.mode = manifest.mode
    const changes = await collectChanges(stage, root, before)
    // 索引与批次完成标记最后写入；没有章节的新书仍保留空正文目录。
    changes.sort((a, b) => Number(a.path === booksIndexFile(root)) - Number(b.path === booksIndexFile(root)))
    await writeJsonAtomic(journalFile, journal)
    changes.push({ path: path.join(batchDir, 'manifest.json'), after: manifest, beforeHash: null })
    changes.push({ path: journalFile, after: { ...journal, status: 'completed', completedAt: new Date().toISOString(), manifest: 'manifest.json' } })
    await planTransaction({ root, txId, files: changes })
    planned = true
    await mkdir(bodyDir(root, manifest.bookId), { recursive: true })
    await commitTransaction({ root, txId })
    return manifest
  } catch (error) {
    if (planned) {
      try {
        await rollbackTransaction({ root, txId })
      } catch (rollbackError) {
        throw new Error('导入未完成，保留事务 ' + txId + ' 供核对：' + rollbackError.message, { cause: error })
      }
    }
    await writeJsonAtomic(journalFile, { ...journal, status: 'rolledBack', reason: error.message })
    throw error
  } finally {
    await rm(stage, { recursive: true, force: true }).catch(() => {})
  }
}
