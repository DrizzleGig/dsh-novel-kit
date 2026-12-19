// 可恢复事务：先落计划与前后镜像，再逐文件替换，最后回读核对。
//
// 这不是「跨文件原子提交」——崩溃后按磁盘事实判断每一项：
//   当前 hash == before → 该项未提交
//   当前 hash == after  → 该项已提交
//   两者都不同           → 外部修改，进入冲突，禁止盲目重放
//
// v2 硬化：
// - 同 txId 的计划/镜像不可变；重复 plan 直接拒绝。
// - 显式 beforeHash=null 表示「计划时文件必须不存在」，不能当没传。
// - 全部 after 但缺回执时，可由计划补回执；提交/恢复幂等。
// - resume 只补 after / 跳过已 after；rollback 只撤仍为 after 的目标。
import { lstat, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileHashOrNull, readJsonSnapshot, sha256, writeJsonAtomic, writeTextAtomic } from './atomic-json.js'

export const TX_ROOT = '.dsh-novel-kit/transactions'
export const TX_SCHEMA_VERSION = 2
export const SAFE_TX = /^(?!.*[.]{2})[A-Za-z0-9._-]{1,120}$/u

export class TransactionError extends Error {
  constructor(code, message, extra = {}) {
    super(message)
    this.name = 'TransactionError'
    this.code = code
    Object.assign(this, extra)
  }
}

function assertTxId(txId) {
  if (!SAFE_TX.test(String(txId ?? ''))) throw new TransactionError('bad-tx-id', 'txId 不合法：' + JSON.stringify(String(txId)))
  return String(txId)
}

export function transactionDir(root, txId) {
  assertTxId(txId)
  if (typeof root !== 'string' || !path.isAbsolute(root)) throw new TransactionError('bad-root', 'transaction: root 必须是绝对路径')
  return path.join(root, TX_ROOT, assertTxId(txId))
}

// v2 只持久化工作区内的相对路径。v1 必须能证明原绝对路径仍属于当前目录。
export async function localTarget(root, file) {
  const target = path.resolve(root, file)
  const rel = path.relative(root, target)
  if (!rel || path.isAbsolute(rel) || rel.split(path.sep)[0] === '..') {
    throw new TransactionError('foreign-path', '目标不在当前工作区，请核对原目录和副本：' + file)
  }
  let part = root
  for (const name of rel.split(path.sep)) {
    part = path.join(part, name)
    try {
      if ((await lstat(part)).isSymbolicLink()) throw new TransactionError('foreign-path', '目标路径包含链接：' + part)
    } catch (error) {
      if (error.code === 'ENOENT') break
      throw error
    }
  }
  return target
}

async function decodePaths(root, record, entries) {
  const seen = new Set()
  const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value)
  if (![1, TX_SCHEMA_VERSION].includes(record.schemaVersion) || !Array.isArray(entries) || !entries.length) {
    throw new TransactionError('transaction-unreadable', '不支持的事务记录')
  }
  for (const item of entries) {
    if (typeof item?.path !== 'string' || path.isAbsolute(item.path) !== (record.schemaVersion === 1) ||
        !hash(item.afterHash) || !(item.beforeHash === null || hash(item.beforeHash))) {
      throw new TransactionError('transaction-unreadable', '事务路径或摘要损坏')
    }
    item.path = await localTarget(root, item.path)
    const key = process.platform === 'win32' ? item.path.toLowerCase() : item.path
    if (seen.has(key)) throw new TransactionError('transaction-unreadable', '事务目标重复')
    seen.add(key)
  }
  return record
}

async function readRecord(root, txId, receipt) {
  const file = await localTarget(root, path.join(transactionDir(root, txId), receipt ? 'receipt.json' : 'plan.json'))
  let record
  try {
    record = (await readJsonSnapshot(file)).json
  } catch (error) {
    if (error.code === 'ENOENT' && receipt) return null
    throw new TransactionError(error.code === 'ENOENT' ? 'plan-missing' : 'transaction-unreadable',
      '事务记录读不出来：' + file + '（' + error.message + '）')
  }
  if (record?.txId !== txId || record.format !== (receipt ? 'kit.transaction.receipt' : 'kit.transaction') ||
      (receipt && !['completed', 'rolledBack'].includes(record.status))) {
    throw new TransactionError('transaction-unreadable', '事务记录损坏：' + txId)
  }
  return decodePaths(root, record, receipt ? record.effects : record.files)
}

const readPlan = (root, id) => readRecord(root, id, false)
const readReceiptOrNull = (root, id) => readRecord(root, id, true)
const relativeEntries = (root, files) => files.map(file => ({ ...file, path: path.relative(root, file.path).split(path.sep).join('/') }))

function sameHash(a, b) {
  return (a ?? null) === (b ?? null)
}

/**
 * 落事务计划；此时业务文件一个字节都不改。
 * @param {{root:string, txId:string, files:Array<{path:string, after:object|string, beforeHash?:string|null}>}} input
 */
export async function planTransaction({ root, txId, files } = {}) {
  assertTxId(txId)
  if (!Array.isArray(files) || files.length === 0) throw new TransactionError('empty-files', 'transaction: files 不能为空')
  const dir = transactionDir(root, txId)
  const planFile = await localTarget(root, path.join(dir, 'plan.json'))
  try {
    await readJsonSnapshot(planFile)
    throw new TransactionError('transaction-exists', `事务计划已存在，不能覆盖：${txId}`)
  } catch (error) {
    if (error instanceof TransactionError) throw error
    if (!(error?.code === 'ENOENT' || /ENOENT/.test(String(error?.message ?? '')))) {
      throw new TransactionError('transaction-unreadable', `事务目录不可用：${txId}（${String(error?.message ?? error)}）`)
    }
  }
  // 独占事务目录，不能把另一次尝试的镜像删掉或覆盖。
  await mkdir(path.dirname(dir), { recursive: true })
  try {
    await mkdir(dir)
  } catch (error) {
    if (error.code === 'EEXIST') throw new TransactionError('transaction-exists', '事务目录已存在：' + txId)
    throw error
  }
  await mkdir(path.join(dir, 'before'), { recursive: true })
  await mkdir(path.join(dir, 'after'), { recursive: true })

  const entries = []
  try {
    for (const [index, file] of files.entries()) {
      if (typeof file?.path !== 'string' || !path.isAbsolute(file.path)) {
        throw new TransactionError('bad-path', `transaction: files[${index}].path 必须是绝对路径`)
      }
      await localTarget(root, file.path)
      const beforeHash = await fileHashOrNull(file.path)
      if (Object.hasOwn(file, 'beforeHash') && !sameHash(file.beforeHash, beforeHash)) {
        throw new TransactionError('transaction-conflict', `transaction: 冲突（${path.basename(file.path)} 在计划之前已被修改）`)
      }
      const afterText = typeof file.after === 'string' ? file.after : `${JSON.stringify(file.after, null, 2)}\n`
      const afterHash = sha256(afterText)
      const name = String(index).padStart(3, '0')
      if (beforeHash !== null) {
        const original = await readFile(file.path, 'utf8')
        if (sha256(original) !== beforeHash) throw new TransactionError('transaction-conflict', '计划期间目标已变化')
        await writeFile(path.join(dir, 'before', name + '.txt'), original, 'utf8')
      }
      await writeFile(path.join(dir, 'after', `${name}.txt`), afterText, 'utf8')
      entries.push({ path: file.path, beforeHash, afterHash, bytes: Buffer.byteLength(afterText) })
    }

    const plan = {
      format: 'kit.transaction',
      schemaVersion: TX_SCHEMA_VERSION,
      txId,
      createdAt: new Date().toISOString(),
      status: 'planned',
      files: entries,
    }
    await decodePaths(root, plan, relativeEntries(root, entries))
    await writeJsonAtomic(planFile, { ...plan, files: relativeEntries(root, entries) }, { ensureDir: true })
    return { dir, plan }
  } catch (error) {
    // 计划未落盘：清掉本次写出的镜像，避免半个计划目录被误认为可恢复事务。
    await rm(dir, { recursive: true, force: true }).catch(() => {})
    throw error
  }
}

async function writeReceipt(root, txId, status, effects) {
  const receipt = {
    format: 'kit.transaction.receipt',
    schemaVersion: TX_SCHEMA_VERSION,
    txId,
    status,
    completedAt: new Date().toISOString(),
    effects,
  }
  await writeJsonAtomic(path.join(transactionDir(root, txId), 'receipt.json'), { ...receipt, effects: relativeEntries(root, effects) }, { ensureDir: true })
  return receipt
}

async function checkTarget(root, file, expected) {
  await localTarget(root, file.path)
  if (!sameHash(await fileHashOrNull(file.path), expected)) {
    throw new TransactionError('transaction-conflict', '事务冲突，目标已变化：' + file.path)
  }
}

// 先核实整批所需镜像，再逐个替换。直接使用已验证的字节，避免校验后再读变动的镜像。
async function applyChanges(root, txId, current, undo) {
  const { files } = current.plan
  const dir = transactionDir(root, txId)
  const side = undo ? 'before' : 'after'
  const changes = []
  for (const [i, file] of files.entries()) {
    const state = current.files[i].state
    if (state !== (undo ? 'applied' : 'pending') || file.beforeHash === file.afterHash) continue
    const expected = undo ? file.beforeHash : file.afterHash
    let text = null
    if (expected !== null) {
      const image = await localTarget(root, path.join(dir, side, String(i).padStart(3, '0') + '.txt'))
      text = await readFile(image, 'utf8')
      if (sha256(text) !== expected) throw new TransactionError('image-mismatch', '事务镜像损坏：' + image)
    }
    changes.push({ file, text, expected })
  }
  for (const { file, text, expected } of changes) {
    const beforeReplace = () => checkTarget(root, file, undo ? file.afterHash : file.beforeHash)
    if (text === null) {
      await beforeReplace()
      await rm(file.path)
    } else {
      await writeTextAtomic(file.path, text, { beforeReplace })
    }
    await checkTarget(root, file, expected)
  }
  for (const file of files) await checkTarget(root, file, undo ? file.beforeHash : file.afterHash)
  const restored = new Set(changes.map(c => c.file))
  return writeReceipt(root, txId, undo ? 'rolledBack' : 'completed', files.map(({ path, beforeHash, afterHash }, i) => ({
    path, beforeHash, afterHash, ...(undo ? { restored: restored.has(files[i]) } : {}),
  })))
}

export async function commitTransaction({ root, txId } = {}) {
  const current = await recoverTransaction({ root, txId })
  if (current.status === 'rolledBack') throw new TransactionError('transaction-rolled-back', '事务已回滚，不能续交：' + txId)
  if (current.status === 'conflict') throw new TransactionError('transaction-conflict', '事务冲突，不能续交：' + txId, { recovery: current })
  if (current.receipt) return current.receipt
  return applyChanges(root, txId, current, false)
}

/** 读已提交事务的回执；崩溃后恢复会话时用（不依赖原进程内存）。 */
export async function readTransactionReceipt({ root, txId } = {}) {
  assertTxId(txId)
  const receipt = await readReceiptOrNull(root, txId)
  if (!receipt) throw new TransactionError('receipt-missing', `事务还没有回执：${txId}`)
  return receipt
}

/**
 * 按磁盘事实判断事务进度。
 * @returns {{status:'completed'|'not_started'|'partial'|'conflict', files:Array<{path:string,state:string}>,
 *  receiptMissing:boolean, receipt:object|null, plan:object}}
 */
export async function recoverTransaction({ root, txId } = {}) {
  assertTxId(txId)
  const plan = await readPlan(root, txId)
  const receipt = await readReceiptOrNull(root, txId)
  if (receipt) {
    if (receipt.effects.length !== plan.files.length || plan.files.some((file, i) =>
      ['path', 'beforeHash', 'afterHash'].some(key => file[key] !== receipt.effects[i][key]))) {
      throw new TransactionError('transaction-unreadable', '事务计划与回执不一致：' + txId)
    }
    return { status: receipt.status === 'rolledBack' ? 'rolledBack' : 'completed', files: plan.files.map((file) => ({ path: file.path, state: 'decided' })), receiptMissing: false, receipt, plan }
  }
  const files = []
  for (const file of plan.files) {
    const current = await fileHashOrNull(file.path)
    let state
    if (sameHash(current, file.afterHash)) state = 'applied'
    else if (sameHash(current, file.beforeHash)) state = 'pending'
    else state = 'conflict'
    files.push({ path: file.path, state })
  }
  if (files.every((file) => file.state === 'applied')) {
    return { status: 'completed', files, receiptMissing: true, receipt: null, plan }
  }
  if (files.every((file) => file.state === 'pending')) return { status: 'not_started', files, receiptMissing: false, receipt: null, plan }
  if (files.some((file) => file.state === 'conflict')) return { status: 'conflict', files, receiptMissing: false, receipt: null, plan }
  return { status: 'partial', files, receiptMissing: false, receipt: null, plan }
}

/** 只读检查：恢复分类 + 计划/回执，不写任何业务文件。 */
export async function inspectTransaction({ root, txId } = {}) {
  return recoverTransaction({ root, txId })
}

/**
 * 续交一个 partial 事务：after 跳过、pending 补交；conflict 拒绝。
 * 全部落盘后补回执，再返回。
 */
export const resumeTransaction = commitTransaction

/** 已有完成回执的事务不能借回滚重写历史。 */
export async function rollbackTransaction({ root, txId } = {}) {
  const current = await recoverTransaction({ root, txId })
  if (current.status === 'rolledBack') return current.receipt
  if (current.receipt) throw new TransactionError('transaction-completed', '事务已完成，不能回滚：' + txId)
  if (current.status === 'conflict') throw new TransactionError('transaction-conflict', '事务冲突，不能回滚：' + txId, { recovery: current })
  return applyChanges(root, txId, current, true)
}

/** 列出未完成的事务 id（有 plan、无 receipt）。 */
export async function pendingTransactions(root) {
  const dir = path.join(root, TX_ROOT)
  let names = []
  try {
    names = (await readdir(dir, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name)
  } catch {
    return []
  }
  const out = []
  for (const txId of names) {
    try {
      await readFile(path.join(dir, txId, 'receipt.json'))
    } catch {
      // plan 也没有的目录不算 pending
      try { await readFile(path.join(dir, txId, 'plan.json')); out.push(txId) } catch { /* ignore */ }
    }
  }
  return out
}
