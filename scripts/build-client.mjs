// 客户端构建入口：把源文件内联进 client.js 的标记块。
//
// 为什么不是打包器：宿主只给 `window.__ModuleLoader__.load({id, factory(require)})`，
// factory 里 `require` 只拿得到 React；再加一层运行时模块加载会把「第二份 React」
// 和「发布产物与源码不同步」一起引进来。所以这一步只做「源文件 → 单文件产物」的
// 内联与校验，JS 仍然是一份可读的单文件。
//
// 维护以下模块：
//   1) NK:STYLE —— client-src/styles.css
//   2) NK:REMOTE —— lib/host/remote-contract.js 的方法表（客户端契约不再手抄）
//   3) NK:UIKIT 和 NK:TRIAL —— 展示工具和选段试写
//
// 用法：
//   node scripts/build-client.mjs           # 写入产物
//   node scripts/build-client.mjs --check   # 只校验是否需要重建（CI / 验收用）
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { REMOTE_METHOD_SPECS } from '../lib/host/remote-contract.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '..')
const clientFile = path.join(repo, 'client.js')
const styleFile = path.join(repo, 'client-src', 'styles.css')
const uiKitFile = path.join(repo, 'client-src', 'ui-kit.js')
const trialFile = path.join(repo, 'client-src', 'selection-trial.js')
const TRIAL_BEGIN = '/* NK:TRIAL:BEGIN */'
const TRIAL_END = '/* NK:TRIAL:END */'
const REVIEW_BEGIN = '/* NK:CHAPTER:BEGIN */'
const REVIEW_END = '/* NK:CHAPTER:END */'
const reviewFile = path.join(repo, 'client-src', 'chapter-review.js')

const BEGIN = '/* NK:STYLE:BEGIN —— 由 scripts/build-client.mjs 维护 */'
const END = '/* NK:STYLE:END */'
const REMOTE_BEGIN = '/* NK:REMOTE:BEGIN —— 由 scripts/build-client.mjs 维护 */'
const REMOTE_END = '/* NK:REMOTE:END */'
const UIKIT_BEGIN = '/* NK:UIKIT:BEGIN —— 由 scripts/build-client.mjs 维护 */'
const UIKIT_END = '/* NK:UIKIT:END */'

function renderStyleBlock(css) {
  const body = css
    .replace(/\r\n/g, '\n')
    .replace(/^\n+/, '')
    .replace(/\s+$/, '')
    .split('\n')
    .map((line) => (line ? '      ' + line : ''))
    .join('\n')
  return `${BEGIN}\n${body}\n${END}`
}

/** 客户端 remote 契约：方法表从 Host 契约同源生成，两处不再手抄。 */
function renderRemoteBlock(specs) {
  const rows = specs.map(([method, withRequest]) => `      ['${method}', ${withRequest === true}]`).join(',\n')
  return `${REMOTE_BEGIN}\n    const REMOTE_METHOD_SPECS = [\n${rows},\n    ]\n${REMOTE_END}`
}

/** 纯展示工具：源码是 client-src/ui-kit.js，内联时去掉 export。 */
function renderClientModule(source, begin, end) {
  const body = source
    .replace(/\r\n/g, '\n')
    .replace(/^export\s+/gmu, '')
    .trim()
    .split('\n')
    .map((line) => (line ? '    ' + line : ''))
    .join('\n')
  return `${begin}\n${body}\n${end}`
}

/** 在 source 里找到标记块，返回当前内容与「替换后写回」的函数。 */
function locateBlock(source, beginMarker, endMarker, label) {
  const beginAt = source.indexOf(beginMarker)
  const endAt = source.indexOf(endMarker)
  if (beginAt < 0 || endAt < 0 || endAt < beginAt) {
    throw new Error(label + '：client.js 里找不到标记块（' + beginMarker + ' / ' + endMarker + '）')
  }
  return {
    current: source.slice(beginAt, endAt + endMarker.length),
    apply: (value) => source.slice(0, beginAt) + value + source.slice(endAt + endMarker.length),
  }
}

export async function buildClient({ check = false } = {}) {
  const source = await readFile(clientFile, 'utf8')
  const css = await readFile(styleFile, 'utf8')
  const uiKit = await readFile(uiKitFile, 'utf8')
  const nextStyle = renderStyleBlock(css)
  const nextRemote = renderRemoteBlock(REMOTE_METHOD_SPECS)
  const nextUiKit = renderClientModule(uiKit, UIKIT_BEGIN, UIKIT_END)
  const nextTrial = renderClientModule(await readFile(trialFile, 'utf8'), TRIAL_BEGIN, TRIAL_END)
  const nextReview = renderClientModule(await readFile(reviewFile, 'utf8'), REVIEW_BEGIN, REVIEW_END)

  // 产物不变量：唯一入口、单份 React、没有运行时相对 require。
  const problems = []
  if (!source.includes('window.__ModuleLoader__.load(')) problems.push('缺少 window.__ModuleLoader__.load')
  if (!source.includes("id: 'dsh-novel-kit'")) problems.push("缺少 id: 'dsh-novel-kit'")
  if (/require\((['"])\.\//u.test(source)) problems.push("出现运行时相对 require('./…')：宿主只提供 React")
  if (problems.length) throw new Error('产物不变量被破坏：\n- ' + problems.join('\n- '))

  const style = locateBlock(source, BEGIN, END, '样式块')
  const remote = locateBlock(source, REMOTE_BEGIN, REMOTE_END, 'remote 契约块')
  const uiBlock = locateBlock(source, UIKIT_BEGIN, UIKIT_END, 'ui-kit 块')
  const trial = locateBlock(source, TRIAL_BEGIN, TRIAL_END, '试写块')
  const review = locateBlock(source, REVIEW_BEGIN, REVIEW_END, '章节复核块')
  const needsBuild = style.current !== nextStyle || remote.current !== nextRemote || uiBlock.current !== nextUiKit ||
    trial.current !== nextTrial || review.current !== nextReview
  const methods = REMOTE_METHOD_SPECS.length

  if (check) return { ok: !needsBuild, needsBuild, methods }
  if (!needsBuild) return { ok: true, changed: false, methods }

  // 逐块替换，每块都按「替换之后的文件」重新定位，避免偏移互相干扰。
  let rebuilt = source
  for (const [beginMarker, endMarker, next, label] of [
    [REVIEW_BEGIN, REVIEW_END, nextReview, '章节复核块'],
    [TRIAL_BEGIN, TRIAL_END, nextTrial, '试写块'],
    [UIKIT_BEGIN, UIKIT_END, nextUiKit, 'ui-kit 块'],
    [BEGIN, END, nextStyle, '样式块'],
    [REMOTE_BEGIN, REMOTE_END, nextRemote, 'remote 契约块'],
  ]) {
    rebuilt = locateBlock(rebuilt, beginMarker, endMarker, label).apply(next)
  }
  await writeFile(clientFile, rebuilt, 'utf8')
  return { ok: true, changed: true, methods }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const check = process.argv.includes('--check')
  const result = await buildClient({ check })
  if (check && !result.ok) {
    console.error('client.js 与源文件不一致，请运行 `npm run build:client`。')
    process.exit(1)
  }
  console.log(check
    ? 'client.js 与源文件一致（样式 + ' + result.methods + ' 个 remote 方法）'
    : (result.changed ? '已内联样式与 remote 契约并写回 client.js' : '产物已是最新'))
}
