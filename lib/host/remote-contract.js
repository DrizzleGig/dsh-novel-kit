/**
 * Typert remote contract for the "小说" sidebar panel.
 *
 * Same shape as the other novel plugins: the Client mounts this contract with
 * ctx.remote.$mount(); the Host registers it with ctx.typert.register().
 * Keep dependency-free.
 */
function scalar(validate) {
  return {
    parse(value) {
      validate(value)
      return value
    },
    safeParse(value) {
      try {
        validate(value)
        return { success: true, data: value }
      } catch (error) {
        return { success: false, error }
      }
    },
  }
}

const sessionIdSchema = scalar((value) => {
  if (typeof value !== 'string' || value.length === 0) throw new Error('sessionId must be a non-empty string')
})

const requestSchema = scalar((value) => {
  if (value === undefined || value === null) return
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('request must be a plain object')
})

const payloadSchema = scalar(() => {})

function strictCodec(typeSymbol, schema) {
  return { mode: 'strict', typeSymbol, create: () => schema }
}

function parameter(name, schema) {
  return { name, wire: name, source: 'json', codec: strictCodec(name, schema) }
}

const methods = ['identity', 'getSnapshot', 'getDiagnostics', 'getDecisions', 'getMemory', 'getStyle', 'getStyleBrief', 'getCanon', 'getPlan', 'getOperations', 'previewContext', 'setChapterBasis', 'getFinishReview', 'discardFinishReview', 'prepareFinishReview', 'confirmFinishReview', 'previewTrial', 'generateTrial', 'cancelTrial', 'resumeChapter', 'searchMemory', 'listSourceFiles', 'decide', 'reviseDecision', 'savePlan', 'memoryAction', 'getSettings', 'setMaster', 'setSessionEnabled', 'setMode', 'importStyle', 'confirmStyle', 'unbindStyle', 'rateStyle', 'remeasureStyle', 'removeStyleProfile', 'saveStyleReader', 'updateStyleRule', 'addStyleCandidate', 'getStyleHistory', 'importCanon', 'listSources', 'listStyleProfiles', 'createBook', 'startChapter', 'getDraft', 'saveDraft', 'saveRecoveryDraft', 'updateCanon', 'confirmCanon', 'getInbox', 'getSourceExcerpt', 'getCanonQueue', 'reviewCanonChange', 'applyCanonChanges', 'previewLegacy', 'importLegacy', 'migrateKitLegacy', 'getMedia', 'reviewMedia', 'listComicPages', 'getComicPage', 'ocrComicPages', 'hongguoSearch', 'hongguoSeries', 'hongguoEpisodes', 'hongguoDanmaku', 'getPersonas', 'confirmPersona', 'importPersonaSnapshot', 'previewPersonaSnapshot', 'getRuns', 'createRun', 'updateRun', 'getAnalysis']

const requestMethods = ['getSnapshot', 'getDecisions', 'getMemory', 'getStyle', 'getStyleBrief', 'getCanon', 'getPlan', 'getOperations', 'previewContext', 'setChapterBasis', 'getFinishReview', 'discardFinishReview', 'prepareFinishReview', 'confirmFinishReview', 'previewTrial', 'generateTrial', 'cancelTrial', 'resumeChapter', 'searchMemory', 'listSourceFiles', 'decide', 'reviseDecision', 'savePlan', 'memoryAction', 'getSettings', 'setMaster', 'setSessionEnabled', 'setMode', 'importStyle', 'confirmStyle', 'unbindStyle', 'rateStyle', 'remeasureStyle', 'removeStyleProfile', 'saveStyleReader', 'updateStyleRule', 'addStyleCandidate', 'getStyleHistory', 'importCanon', 'listSources', 'listStyleProfiles', 'createBook', 'startChapter', 'getDraft', 'saveDraft', 'saveRecoveryDraft', 'updateCanon', 'confirmCanon', 'getInbox', 'getSourceExcerpt', 'getCanonQueue', 'reviewCanonChange', 'applyCanonChanges', 'importLegacy', 'migrateKitLegacy', 'getMedia', 'reviewMedia', 'listComicPages', 'getComicPage', 'ocrComicPages', 'hongguoSearch', 'hongguoSeries', 'hongguoEpisodes', 'hongguoDanmaku', 'getPersonas', 'confirmPersona', 'importPersonaSnapshot', 'previewPersonaSnapshot', 'getRuns', 'createRun', 'updateRun', 'getAnalysis']

/** [方法名, 是否带 request 参数]：客户端契约由构建脚本从这里同源生成。 */
export const REMOTE_METHOD_SPECS = methods.map((method) => [method, requestMethods.includes(method)])

export const DESCRIPTORS = methods.map((method) => ({
  id: `dsh-novel-kit#novelKitPanel/${method}`,
  namespace: 'novelKitPanel',
  service: 'novelKitPanel',
  method,
  invocation: { kind: 'direct' },
  parameters: requestMethods.includes(method)
    ? [parameter('sessionId', sessionIdSchema), parameter('request', requestSchema)]
    : [parameter('sessionId', sessionIdSchema)],
  result: strictCodec('KitPanelPayload', payloadSchema),
}))

export const TYPERT_REMOTE = { package: 'dsh-novel-kit', descriptors: DESCRIPTORS }
