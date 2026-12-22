import { useCallback, useEffect, useRef, useState } from 'react'
import { api, ApiError, formatApiError, isApiError, unwrap } from '@/api/client'
import type { components } from '@/api/schema'
import { inferSources, type Exploration, type FactType, type SourceDraft } from '@/lib/exploration'

export type ValueType = 'text' | 'int' | 'bool'
export type ExpectedMode = 'literal' | 'row'

export interface InputFieldDraft {
  key: string
  type: ValueType
  value: string
}

export interface RowDraft {
  id: string
  fields: InputFieldDraft[]
}

export interface CheckDraft {
  id: string
  actual: string
  op: 'eq' | 'gte' | 'lte'
  expectedMode: ExpectedMode
  expectedLiteral: string
  expectedType: ValueType
  expectedRowKey: string
  block: boolean
}

export const FACT_TYPES: FactType[] = ['int', 'str', 'bool', 'number', 'scalar', 'json']

export interface DiscoveryDraft {
  suiteId: string
  name: string
  goal: string
  caseId: string
  caseName: string
  binding: '' | 'external_sources'
  rows: RowDraft[]
  sources: SourceDraft[]
  checks: CheckDraft[]
}

export function newCheck(index: number): CheckDraft {
  return {
    id: `check-${index + 1}`,
    actual: '',
    op: 'eq',
    expectedMode: 'literal',
    expectedLiteral: '',
    expectedType: 'text',
    expectedRowKey: '',
    block: true,
  }
}

export function newDraft(exploration: Exploration): DiscoveryDraft {
  const fields = Object.entries(exploration.steps[0]?.facts ?? {})
    .slice(0, 2)
    .map(([key, value]): InputFieldDraft => ({
      key,
      type: typeof value === 'number' ? 'int' : typeof value === 'boolean' ? 'bool' : 'text',
      value: typeof value === 'string' ? value : JSON.stringify(value),
    }))
  return {
    suiteId: `task-${exploration.id.replace(/[^A-Za-z0-9_-]/g, '').slice(-8)}`,
    name: exploration.goal.slice(0, 80),
    goal: exploration.goal,
    caseId: 'case-1',
    caseName: '确认的发现',
    binding: '',
    rows: [{ id: 'row-1', fields }],
    sources: inferSources(exploration),
    checks: [newCheck(0)],
  }
}

export type ServerSuiteDraft =
  | components['schemas']['ChecklistSuiteDraft']
  | components['schemas']['DiscoverySuiteDraft']
export type DraftKind = components['schemas']['DraftKind']
export type VersionSource = components['schemas']['VersionSource']

export interface DraftSnapshot<C> {
  target_suite_id: string
  base_version: number
  source: VersionSource | null
  content: C
}

export class DraftSaveError extends Error {
  readonly conflict: boolean

  constructor(message: string, conflict: boolean) {
    super(message)
    this.name = 'DraftSaveError'
    this.conflict = conflict
  }
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([left], [right]) =>
      left.localeCompare(right),
    )
    return `{${entries
      .map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`)
      .join(',')}}`
  }
  return JSON.stringify(value)
}

/**
 * Server-backed autosave for checklist and discovery drafts. Saves are
 * serialized so a late response for older content never marks newer edits as
 * saved; revision conflicts retain the local content for explicit review.
 */
export function useServerDraft<C>(
  kind: DraftKind,
  snapshot: DraftSnapshot<C>,
  initialDraft: ServerSuiteDraft | null = null,
  debounceMs = 0,
  enabled = true,
) {
  const fingerprint = stableStringify(snapshot)
  const latestSnapshotRef = useRef(snapshot)
  latestSnapshotRef.current = snapshot
  const latestFingerprintRef = useRef(fingerprint)
  latestFingerprintRef.current = fingerprint

  const initialFingerprint = useRef(stableStringify(snapshot)).current
  const [draftId, setDraftId] = useState<string | null>(initialDraft?.id ?? null)
  const draftIdRef = useRef<string | null>(initialDraft?.id ?? null)
  const [revision, setRevision] = useState<number | null>(initialDraft?.revision ?? null)
  const revisionRef = useRef<number | null>(initialDraft?.revision ?? null)
  const [savedAt, setSavedAt] = useState<number | null>(initialDraft?.updated_ms ?? null)
  const savedAtRef = useRef<number | null>(initialDraft?.updated_ms ?? null)
  const [savedFingerprint, setSavedFingerprint] = useState(initialFingerprint)
  const savedFingerprintRef = useRef(initialFingerprint)
  const [saving, setSaving] = useState(false)
  const savingRef = useRef(false)
  const [saveError, setSaveErrorState] = useState<string | null>(null)
  const saveErrorRef = useRef<string | null>(null)
  const [conflict, setConflictState] = useState(false)
  const conflictRef = useRef(false)
  const mutedRef = useRef(false)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const promiseRef = useRef<Promise<void> | null>(null)

  const setSaveError = useCallback((message: string | null) => {
    saveErrorRef.current = message
    setSaveErrorState(message)
  }, [])

  const setConflict = useCallback((value: boolean) => {
    conflictRef.current = value
    setConflictState(value)
  }, [])

  const writeDraft = useCallback(
    async (current: DraftSnapshot<C>): Promise<ServerSuiteDraft> => {
      const content =
        kind === 'checklist'
          ? (current.content as components['schemas']['ChecklistDraftContent'])
          : (current.content as components['schemas']['DiscoveryDraftContent'])
      if (kind === 'discovery' && current.source === null) {
        throw new DraftSaveError('发现草稿必须关联确认来源', false)
      }
      if (draftIdRef.current === null) {
        const result =
          kind === 'checklist'
            ? await api.POST('/api/v1/suite-drafts', {
                body: {
                  kind: 'checklist',
                  target_suite_id: current.target_suite_id,
                  base_version: current.base_version,
                  content: content as components['schemas']['ChecklistDraftContent'],
                  source: current.source,
                },
              })
            : await api.POST('/api/v1/suite-drafts', {
                body: {
                  kind: 'discovery',
                  target_suite_id: current.target_suite_id,
                  base_version: current.base_version,
                  content: content as components['schemas']['DiscoveryDraftContent'],
                  source: current.source!,
                },
              })
        return unwrap(result)
      }
      return unwrap(
        await api.PUT('/api/v1/suite-drafts/{draft_id}', {
          params: { path: { draft_id: draftIdRef.current } },
          body: {
            expected_revision: revisionRef.current ?? 1,
            target_suite_id: current.target_suite_id,
            base_version: current.base_version,
            content:
              content as
                | components['schemas']['ChecklistDraftContent']
                | components['schemas']['DiscoveryDraftContent'],
            source: current.source,
          },
        }),
      )
    },
    [kind],
  )

  const startSaves = useCallback((): Promise<void> => {
    if (promiseRef.current !== null) return promiseRef.current
    savingRef.current = true
    setSaving(true)
    const run = Promise.resolve().then(async () => {
      try {
        while (!conflictRef.current && !mutedRef.current) {
          const current = latestSnapshotRef.current
          const currentFingerprint = stableStringify(current)
          if (
            draftIdRef.current !== null &&
            currentFingerprint === savedFingerprintRef.current
          ) {
            break
          }
          try {
            const saved = await writeDraft(current)
            draftIdRef.current = saved.id
            setDraftId(saved.id)
            revisionRef.current = saved.revision
            setRevision(saved.revision)
            savedAtRef.current = saved.updated_ms
            setSavedAt(saved.updated_ms)
            savedFingerprintRef.current = currentFingerprint
            setSavedFingerprint(currentFingerprint)
            setSaveError(null)
            if (mutedRef.current) break
          } catch (error) {
            if (isApiError(error) && error.code === 'REVISION_CONFLICT') {
              setConflict(true)
              setSaveError(null)
            } else if (error instanceof DraftSaveError) {
              setSaveError(error.message)
            } else {
              setSaveError(formatApiError(error))
            }
            break
          }
        }
      } finally {
        savingRef.current = false
        setSaving(false)
        promiseRef.current = null
      }
    })
    promiseRef.current = run
    return run
  }, [setConflict, setSaveError, writeDraft])

  useEffect(() => {
    if (!enabled || mutedRef.current) return
    if (fingerprint === savedFingerprintRef.current) return
    if (conflictRef.current) return
    if (debounceMs <= 0) {
      void startSaves()
      return
    }
    if (timerRef.current !== null) clearTimeout(timerRef.current)
    timerRef.current = setTimeout(() => {
      timerRef.current = null
      void startSaves()
    }, debounceMs)
    return () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current)
        timerRef.current = null
      }
    }
  }, [fingerprint, startSaves, debounceMs, enabled])

  const flush = useCallback(async () => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
    if (!conflictRef.current) {
      await startSaves()
    }
    if (conflictRef.current) {
      throw new DraftSaveError('草稿已被其他会话更新，请重新核对', true)
    }
    if (saveErrorRef.current !== null) {
      throw new DraftSaveError(saveErrorRef.current, false)
    }
    if (draftIdRef.current === null || revisionRef.current === null) {
      throw new DraftSaveError('草稿尚未保存', false)
    }
    return {
      draftId: draftIdRef.current,
      revision: revisionRef.current,
      baseVersion: latestSnapshotRef.current.base_version,
    }
  }, [startSaves])

  const retrySave = useCallback(async () => {
    setSaveError(null)
    await startSaves()
  }, [setSaveError, startSaves])

  const markConflict = useCallback(() => {
    setSaveError(null)
    setConflict(true)
  }, [setConflict, setSaveError])

  const resolveConflictKeepMine = useCallback(async () => {
    const id = draftIdRef.current
    if (id === null) return
    setSaveError(null)
    try {
      const latest = await unwrap(
        await api.GET('/api/v1/suite-drafts/{draft_id}', { params: { path: { draft_id: id } } }),
      )
      revisionRef.current = latest.revision
      setRevision(latest.revision)
      setConflict(false)
      await startSaves()
    } catch (error) {
      setSaveError(formatApiError(error))
    }
  }, [setConflict, setSaveError, startSaves])

  const discard = useCallback(async () => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
    mutedRef.current = true
    try {
      if (promiseRef.current !== null) {
        await promiseRef.current
      }
      const id = draftIdRef.current
      if (id !== null) {
        const result = await api.DELETE('/api/v1/suite-drafts/{draft_id}', {
          params: { path: { draft_id: id } },
        })
        if (!result.response.ok) {
          const body = result.error as components['schemas']['Error'] | undefined
          if (body && typeof body.code === 'string') {
            throw new ApiError(result.response.status, body)
          }
          throw new ApiError(result.response.status, {
            code: 'HTTP_ERROR',
            message: `请求失败 (${result.response.status})`,
            field: null,
            retryable: false,
          })
        }
      }
    } catch (error) {
      mutedRef.current = false
      throw error
    }
    draftIdRef.current = null
    revisionRef.current = null
    savedAtRef.current = null
    setDraftId(null)
    setRevision(null)
    setSavedAt(null)
    setSaveError(null)
    setConflict(false)
  }, [setConflict, setSaveError])

  return {
    draftId,
    revision,
    savedAt,
    saving,
    dirty: fingerprint !== savedFingerprint,
    saveError,
    conflict,
    flush,
    retrySave,
    markConflict,
    resolveConflictKeepMine,
    discard,
  }
}
