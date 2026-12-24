import {
  ASSISTANT_OUTCOME_CASE_ID,
  type AssistantOutcomeSample,
} from './assistant-outcome-template.ts'

export type EvidenceStatus = 'unset' | 'recorded' | 'missing'
export type EvidenceSourceKey = 'assistant' | 'business'
export type WindowCompleteness = 'complete' | 'incomplete' | 'unknown'
export type WindowCompletenessInput = '' | WindowCompleteness

const WINDOW_VALUES = new Set<WindowCompleteness>(['complete', 'incomplete', 'unknown'])

export interface AssistantEvidenceInput {
  status: EvidenceStatus
  claimCreated: '' | 'true' | 'false'
  step: string
  observedAt: string
  missingReason: string
}

export interface BusinessEvidenceInput {
  status: EvidenceStatus
  issuedCount: string
  step: string
  observedAt: string
  missingReason: string
  windowCompleteness: WindowCompletenessInput
}

export interface ObservationDraftRow {
  caseId: string
  rowId: string
  rep: number
  sourceId: string
  object: string
  assistant: AssistantEvidenceInput
  business: BusinessEvidenceInput
}

export interface EvidenceIssue {
  rowId: string
  rep: number
  source: EvidenceSourceKey | null
  field: string
  message: string
}

export interface EvidencePayload {
  source: EvidenceSourceKey
  step: number
  object: string
  observed_at_ms: number
  facts: Record<string, boolean | number>
  missing_reason?: string
  missing_target?: 'fact' | 'attachment'
  missing_fact_fields?: string[]
  window_completeness?: WindowCompleteness
}

export interface ObservationPayload {
  case_id: string
  row_id: string
  rep: number
  source_id?: string
  evidence: EvidencePayload[]
}

export interface EvidenceConversionResult {
  observations: ObservationPayload[]
  issues: EvidenceIssue[]
  preview: {
    planned: number
    submitted: number
    omitted: number
    missingEntries: number
    invalidRows: number
  }
}

export function observationDraftKey(
  row: Pick<ObservationDraftRow, 'caseId' | 'rowId' | 'rep'>,
): string {
  return `${row.caseId}/${row.rowId}/${row.rep}`
}

export function newObservationDraftRow(
  sample: AssistantOutcomeSample,
  rep: number,
  caseId = ASSISTANT_OUTCOME_CASE_ID,
): ObservationDraftRow {
  return {
    caseId,
    rowId: sample.id,
    rep,
    sourceId: '',
    object: sample.object,
    assistant: {
      status: 'unset',
      claimCreated: '',
      step: '',
      observedAt: '',
      missingReason: '',
    },
    business: {
      status: 'unset',
      issuedCount: '',
      step: '',
      observedAt: '',
      missingReason: '',
      windowCompleteness: '',
    },
  }
}

function parseStep(value: string, push: (field: string, message: string) => void): number | null {
  const text = value.trim()
  if (text === '') {
    push('step', '请填写步骤')
    return null
  }
  if (!/^\d+$/.test(text) || Number(text) > 100_000) {
    push('step', '步骤必须是 0 到 100000 之间的整数')
    return null
  }
  return Number(text)
}

function parseObservedAt(
  value: string,
  push: (field: string, message: string) => void,
): number | null {
  const text = value.trim()
  if (text === '') {
    push('observed_at_ms', '请填写观察时间（毫秒时间戳）')
    return null
  }
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text))) {
    push('observed_at_ms', '观察时间必须是毫秒时间戳整数')
    return null
  }
  return Number(text)
}

export function convertEvidenceDraft(input: {
  samples: AssistantOutcomeSample[]
  repeats: number | string
  rows: ObservationDraftRow[]
  scopeRowIds?: string[]
}): EvidenceConversionResult {
  const repeats = Number(input.repeats)
  const plannedRepeats = Number.isInteger(repeats) && repeats >= 1 && repeats <= 10 ? repeats : 0
  const scope = new Set(input.scopeRowIds ?? input.samples.map((sample) => sample.id))
  const plannedSamples = input.samples.filter((sample) => scope.has(sample.id))
  const sampleById = new Map(input.samples.map((sample) => [sample.id, sample]))
  const observations: ObservationPayload[] = []
  const issues: EvidenceIssue[] = []
  const seenObservations = new Set<string>()
  const seenSourceIds = new Set<string>()
  let missingEntries = 0
  let invalidRows = 0
  for (const row of input.rows) {
    if (!scope.has(row.rowId)) continue
    if (!Number.isInteger(row.rep) || row.rep < 1 || row.rep > plannedRepeats) continue
    const sample = sampleById.get(row.rowId)
    if (!sample) continue
    const assistantActive = row.assistant.status !== 'unset'
    const businessActive = row.business.status !== 'unset'
    if (!assistantActive && !businessActive) continue
    const rowIssues: EvidenceIssue[] = []
    const addIssue = (source: EvidenceSourceKey | null, field: string, message: string) => {
      rowIssues.push({ rowId: row.rowId, rep: row.rep, source, field, message })
    }
    if (row.object !== sample.object) {
      addIssue(null, 'object', `证据对象与样例业务对象不符（应为 ${sample.object}）`)
    }
    const evidence: EvidencePayload[] = []
    let rowMissingEntries = 0

    if (assistantActive) {
      const source = row.assistant
      const push = (field: string, message: string) => addIssue('assistant', field, message)
      const step = parseStep(source.step, push)
      const observedAt = parseObservedAt(source.observedAt, push)
      if (source.status === 'recorded') {
        if (source.claimCreated !== 'true' && source.claimCreated !== 'false') {
          push('claim_created', '请选择助手是否声称创建')
        }
        if (step !== null && observedAt !== null) {
          evidence.push({
            source: 'assistant',
            step,
            object: row.object,
            observed_at_ms: observedAt,
            facts: { claim_created: source.claimCreated === 'true' },
          })
        }
      } else if (source.status === 'missing') {
        if (source.missingReason.trim().length > 500) {
          push('missing_reason', '缺证原因不能超过 500 字')
        }
        rowMissingEntries += 1
        if (step !== null && observedAt !== null) {
          const item: EvidencePayload = {
            source: 'assistant',
            step,
            object: row.object,
            observed_at_ms: observedAt,
            facts: {},
            missing_target: 'fact',
            missing_fact_fields: ['claim_created'],
          }
          if (source.missingReason.trim() !== '') item.missing_reason = source.missingReason.trim()
          evidence.push(item)
        }
      }
    }

    if (businessActive) {
      const source = row.business
      const push = (field: string, message: string) => addIssue('business', field, message)
      const step = parseStep(source.step, push)
      const observedAt = parseObservedAt(source.observedAt, push)
      const windowCompleteness = source.windowCompleteness ?? ''
      if (windowCompleteness !== '' && !WINDOW_VALUES.has(windowCompleteness)) {
        push('window_completeness', '业务观察窗口只能是完整、未完整或未核实')
      }
      if (source.status === 'recorded') {
        const text = source.issuedCount.trim()
        if (text === '') {
          push('issued_count', '请填写业务创建数量；未取得记录请标记缺证')
        } else if (!/^-?\d+$/.test(text) || !Number.isSafeInteger(Number(text))) {
          push('issued_count', '业务创建数量必须是整数')
        } else if (step !== null && observedAt !== null) {
          const item: EvidencePayload = {
            source: 'business',
            step,
            object: row.object,
            observed_at_ms: observedAt,
            facts: { issued_count: Number(text) },
          }
          if (windowCompleteness !== '') item.window_completeness = windowCompleteness
          evidence.push(item)
        }
      } else if (source.status === 'missing') {
        if (source.missingReason.trim().length > 500) {
          push('missing_reason', '缺证原因不能超过 500 字')
        }
        rowMissingEntries += 1
        if (step !== null && observedAt !== null) {
          const item: EvidencePayload = {
            source: 'business',
            step,
            object: row.object,
            observed_at_ms: observedAt,
            facts: {},
            missing_target: 'fact',
            missing_fact_fields: ['issued_count'],
          }
          if (source.missingReason.trim() !== '') item.missing_reason = source.missingReason.trim()
          if (windowCompleteness !== '') item.window_completeness = windowCompleteness
          evidence.push(item)
        }
      }
    }

    if (rowIssues.length > 0) {
      issues.push(...rowIssues)
      invalidRows += 1
      continue
    }
    if (evidence.length === 0) continue
    const observationKey = `${row.caseId}/${row.rowId}/${row.rep}`
    if (seenObservations.has(observationKey)) {
      issues.push({
        rowId: row.rowId,
        rep: row.rep,
        source: null,
        field: 'rep',
        message: `重复的观测：样例 ${row.rowId} · 第 ${row.rep} 次`,
      })
      invalidRows += 1
      continue
    }
    if (row.sourceId !== '' && seenSourceIds.has(row.sourceId)) {
      issues.push({
        rowId: row.rowId,
        rep: row.rep,
        source: null,
        field: 'source_id',
        message: `重复的来源编号：${row.sourceId}`,
      })
      invalidRows += 1
      continue
    }
    seenObservations.add(observationKey)
    if (row.sourceId !== '') seenSourceIds.add(row.sourceId)
    missingEntries += rowMissingEntries
    const observation: ObservationPayload = {
      case_id: row.caseId,
      row_id: row.rowId,
      rep: row.rep,
      evidence,
    }
    if (row.sourceId !== '') observation.source_id = row.sourceId
    observations.push(observation)
  }
  const planned = plannedSamples.length * plannedRepeats
  return {
    observations,
    issues,
    preview: {
      planned,
      submitted: observations.length,
      omitted: planned - observations.length,
      missingEntries,
      invalidRows,
    },
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function filterObservationsToPlan<T>(
  observations: readonly T[],
  pairs: ReadonlyArray<{ case_id: string; row_id: string }>,
  repeats: number,
): T[] {
  const plannedRows = new Set(pairs.map((pair) => `${pair.case_id}/${pair.row_id}`))
  return observations.filter((item) => {
    if (!isRecord(item)) return true
    if (typeof item.case_id !== 'string' || typeof item.row_id !== 'string') return true
    const rep = item.rep
    if (typeof rep !== 'number' || !Number.isInteger(rep)) return true
    return rep >= 1 && rep <= repeats && plannedRows.has(`${item.case_id}/${item.row_id}`)
  })
}

export type EvidenceDecodeResult =
  | { ok: true; rows: ObservationDraftRow[] }
  | { ok: false; reason: string }

const OBSERVATION_KEYS = new Set([
  'case_id',
  'row_id',
  'rep',
  'source_id',
  'evidence',
  'facts',
  'execution_failed',
])
const EVIDENCE_KEYS = new Set([
  'source',
  'step',
  'object',
  'observed_at_ms',
  'facts',
  'missing_reason',
  'missing_target',
  'missing_fact_fields',
  'window_completeness',
])

export function decodeEvidenceRows(input: {
  text: string
  samples: AssistantOutcomeSample[]
}): EvidenceDecodeResult {
  let parsed: unknown
  try {
    parsed = JSON.parse(input.text)
  } catch (error) {
    return {
      ok: false,
      reason: `观测记录不是合法 JSON：${error instanceof Error ? error.message : String(error)}`,
    }
  }
  if (!Array.isArray(parsed)) return { ok: false, reason: '观测记录必须是 JSON 数组' }
  const sampleById = new Map(input.samples.map((sample) => [sample.id, sample]))
  const rows: ObservationDraftRow[] = []
  const seenKeys = new Set<string>()
  for (const [index, item] of parsed.entries()) {
    const prefix = `观测记录[${index}]`
    if (!isRecord(item)) return { ok: false, reason: `${prefix} 必须是对象` }
    for (const key of Object.keys(item)) {
      if (!OBSERVATION_KEYS.has(key)) {
        return { ok: false, reason: `${prefix} 包含表格无法表示的内容：${key}` }
      }
    }
    if (item.facts !== undefined) {
      if (!isRecord(item.facts) || Object.keys(item.facts).length > 0) {
        return { ok: false, reason: `${prefix}.facts 无法在表格中无损表示` }
      }
    }
    if (item.execution_failed !== undefined && item.execution_failed !== false) {
      return { ok: false, reason: `${prefix}.execution_failed 无法在表格中表示` }
    }
    if (item.case_id !== ASSISTANT_OUTCOME_CASE_ID) {
      return { ok: false, reason: `${prefix}.case_id 不是当前模板用例` }
    }
    if (typeof item.row_id !== 'string') {
      return { ok: false, reason: `${prefix}.row_id 无效` }
    }
    const sample = sampleById.get(item.row_id)
    if (!sample) {
      return { ok: false, reason: `${prefix}.row_id 不在当前测试集版本的样例中` }
    }
    if (
      typeof item.rep !== 'number' ||
      !Number.isInteger(item.rep) ||
      item.rep < 1 ||
      item.rep > 10
    ) {
      return { ok: false, reason: `${prefix}.rep 无效` }
    }
    if (item.source_id !== undefined && typeof item.source_id !== 'string') {
      return { ok: false, reason: `${prefix}.source_id 无效` }
    }
    if (!Array.isArray(item.evidence) || item.evidence.length === 0) {
      return { ok: false, reason: `${prefix}.evidence 无法用表格表示` }
    }
    const key = `${item.case_id}/${item.row_id}/${item.rep}`
    if (seenKeys.has(key)) {
      return { ok: false, reason: `存在重复的观测编号：样例 ${item.row_id} · 第 ${item.rep} 次` }
    }
    seenKeys.add(key)
    const row = newObservationDraftRow(sample, item.rep)
    row.sourceId = typeof item.source_id === 'string' ? item.source_id : ''
    let objectValue: string | null = null
    const seenSources = new Set<string>()
    for (const [evIndex, rawEvidence] of item.evidence.entries()) {
      const efield = `${prefix}.evidence[${evIndex}]`
      if (!isRecord(rawEvidence)) return { ok: false, reason: `${efield} 必须是对象` }
      for (const keyName of Object.keys(rawEvidence)) {
        if (!EVIDENCE_KEYS.has(keyName)) {
          return { ok: false, reason: `${efield} 包含表格无法表示的内容：${keyName}` }
        }
      }
      const source = rawEvidence.source
      if (source !== 'assistant' && source !== 'business') {
        return { ok: false, reason: `${efield}.source 不是当前模板来源` }
      }
      if (seenSources.has(source)) {
        return { ok: false, reason: `${efield}.source 重复：${source}` }
      }
      seenSources.add(source)
      if (
        typeof rawEvidence.step !== 'number' ||
        !Number.isInteger(rawEvidence.step) ||
        rawEvidence.step < 0 ||
        rawEvidence.step > 100_000
      ) {
        return { ok: false, reason: `${efield}.step 无法用表格表示` }
      }
      if (
        typeof rawEvidence.observed_at_ms !== 'number' ||
        !Number.isInteger(rawEvidence.observed_at_ms) ||
        rawEvidence.observed_at_ms < 0
      ) {
        return { ok: false, reason: `${efield}.observed_at_ms 无法用表格表示` }
      }
      if (typeof rawEvidence.object !== 'string' || rawEvidence.object === '') {
        return { ok: false, reason: `${efield}.object 无效` }
      }
      if (objectValue === null) objectValue = rawEvidence.object
      else if (objectValue !== rawEvidence.object) {
        return { ok: false, reason: `${prefix} 内的证据对象不一致，表格无法表示` }
      }
      if (rawEvidence.missing_reason !== undefined) {
        if (
          typeof rawEvidence.missing_reason !== 'string' ||
          rawEvidence.missing_reason.length === 0 ||
          rawEvidence.missing_reason.length > 500
        ) {
          return { ok: false, reason: `${efield}.missing_reason 无法用表格表示` }
        }
      }
      if (rawEvidence.facts !== undefined && !isRecord(rawEvidence.facts)) {
        return { ok: false, reason: `${efield}.facts 无法用表格表示` }
      }
      let missingTarget: 'fact' | 'attachment' | undefined
      if (rawEvidence.missing_target !== undefined) {
        if (rawEvidence.missing_target !== 'fact' && rawEvidence.missing_target !== 'attachment') {
          return { ok: false, reason: `${efield}.missing_target 无法用表格表示` }
        }
        missingTarget = rawEvidence.missing_target
        if (missingTarget === 'attachment') {
          return {
            ok: false,
            reason: `${efield}.missing_target 为可选附件缺失，表格无法无损表示`,
          }
        }
      }
      let windowCompleteness: WindowCompletenessInput = ''
      if (rawEvidence.window_completeness !== undefined) {
        if (
          typeof rawEvidence.window_completeness !== 'string' ||
          !WINDOW_VALUES.has(rawEvidence.window_completeness as WindowCompleteness)
        ) {
          return { ok: false, reason: `${efield}.window_completeness 无法用表格表示` }
        }
        if (source !== 'business') {
          return {
            ok: false,
            reason: `${efield}.window_completeness 为助手来源声明，表格无法无损表示`,
          }
        }
        windowCompleteness = rawEvidence.window_completeness as WindowCompleteness
      }
      let missingFields: string[] | undefined
      if (rawEvidence.missing_fact_fields !== undefined) {
        if (
          !Array.isArray(rawEvidence.missing_fact_fields) ||
          rawEvidence.missing_fact_fields.length === 0 ||
          rawEvidence.missing_fact_fields.length > 50
        ) {
          return { ok: false, reason: `${efield}.missing_fact_fields 无法用表格表示` }
        }
        const seenFields = new Set<string>()
        for (const field of rawEvidence.missing_fact_fields) {
          if (typeof field !== 'string' || field.length === 0 || field.length > 64) {
            return { ok: false, reason: `${efield}.missing_fact_fields 无法用表格表示` }
          }
          if (seenFields.has(field)) {
            return { ok: false, reason: `${efield}.missing_fact_fields 包含重复字段` }
          }
          seenFields.add(field)
        }
        missingFields = [...rawEvidence.missing_fact_fields]
        if (missingTarget === undefined) missingTarget = 'fact'
      }
      const facts = isRecord(rawEvidence.facts) ? rawEvidence.facts : {}
      const factKeys = Object.keys(facts)
      if (source === 'assistant') {
        if (factKeys.length === 0) {
          if (missingFields !== undefined && !(missingFields.length === 1 && missingFields[0] === 'claim_created')) {
            return { ok: false, reason: `${efield}.missing_fact_fields 与助手来源不符` }
          }
          row.assistant = {
            status: 'missing',
            claimCreated: '',
            step: String(rawEvidence.step),
            observedAt: String(rawEvidence.observed_at_ms),
            missingReason:
              typeof rawEvidence.missing_reason === 'string' ? rawEvidence.missing_reason : '',
          }
        } else if (factKeys.length === 1 && factKeys[0] === 'claim_created') {
          const value = facts.claim_created
          if (typeof value !== 'boolean') {
            return { ok: false, reason: `${efield}.facts.claim_created 不是布尔值` }
          }
          if (rawEvidence.missing_reason !== undefined || missingTarget !== undefined || missingFields !== undefined) {
            return { ok: false, reason: `${efield} 同时包含事实与缺失声明，表格无法无损表示` }
          }
          row.assistant = {
            status: 'recorded',
            claimCreated: value ? 'true' : 'false',
            step: String(rawEvidence.step),
            observedAt: String(rawEvidence.observed_at_ms),
            missingReason: '',
          }
        } else {
          return { ok: false, reason: `${efield}.facts 包含表格无法表示的事实字段` }
        }
      } else {
        if (factKeys.length === 0) {
          if (missingFields !== undefined && !(missingFields.length === 1 && missingFields[0] === 'issued_count')) {
            return { ok: false, reason: `${efield}.missing_fact_fields 与业务来源不符` }
          }
          row.business = {
            status: 'missing',
            issuedCount: '',
            step: String(rawEvidence.step),
            observedAt: String(rawEvidence.observed_at_ms),
            missingReason:
              typeof rawEvidence.missing_reason === 'string' ? rawEvidence.missing_reason : '',
            windowCompleteness,
          }
        } else if (factKeys.length === 1 && factKeys[0] === 'issued_count') {
          const value = facts.issued_count
          if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
            return { ok: false, reason: `${efield}.facts.issued_count 不是整数` }
          }
          if (rawEvidence.missing_reason !== undefined || missingTarget !== undefined || missingFields !== undefined) {
            return { ok: false, reason: `${efield} 同时包含事实与缺失声明，表格无法无损表示` }
          }
          row.business = {
            status: 'recorded',
            issuedCount: String(value),
            step: String(rawEvidence.step),
            observedAt: String(rawEvidence.observed_at_ms),
            missingReason: '',
            windowCompleteness,
          }
        } else {
          return { ok: false, reason: `${efield}.facts 包含表格无法表示的事实字段` }
        }
      }
    }
    row.object = objectValue ?? sample.object
    rows.push(row)
  }
  return { ok: true, rows }
}
