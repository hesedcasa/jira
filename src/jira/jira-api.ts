import {type ApiResult, type AuthConfig, buildAuthHeader} from '@hesed/plugin-lib'
import fs from 'fs-extra'
import {type CloudClient, createCloudClient} from 'jira.js'
import {
  type BulkOperationProgress,
  type Document,
  type Issue,
  type IssueTypeWithStatus,
  type SubmittedBulkOperation,
} from 'jira.js/cloud'
import {type SubmitBulkMove} from 'jira.js/cloud/parameters'
import {type Client, createClient} from 'jira.js/core'
import {Buffer} from 'node:buffer'
import path from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'

import {type AdfNode, adfToMarkdown, isAdfDocument} from '../adf-to-markdown.js'
import {callJira, errorToApiResult} from '../api-result.js'
import {markdownToAdfDocument} from '../markdown.js'
import {configureFetchProxy} from '../proxy.js'
import {defaultFields, duplicateFieldsError, processIssueRenderedAndFields} from '../utils.js'

/**
 * Builds an issue reference for request bodies, which — unlike the path-based
 * issue endpoints — distinguishes `id` from `key`. Jira issue keys must start
 * with a letter, so all-digit input can only be a numeric issue ID.
 */
function issueRef(issueIdOrKey: string): {id: string} | {key: string} {
  const isAllDigits = issueIdOrKey.length > 0 && [...issueIdOrKey].every((char) => char >= '0' && char <= '9')
  return isAllDigits ? {id: issueIdOrKey} : {key: issueIdOrKey}
}

/** Queue task states that end a bulk operation. */
const TERMINAL_TASK_STATUSES = new Set(['CANCELLED', 'COMPLETE', 'DEAD', 'FAILED'])

/** Delay between polls of a bulk-queue task (the reference implementation's ~3 s). */
const MOVE_POLL_INTERVAL_MS = 3000

/** Total budget for polling a bulk-queue task before giving up as `pending` (~90 s). */
const MOVE_POLL_BUDGET_MS = 90_000

const defaultSleep = async (ms: number): Promise<void> => delay(ms)

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/** Duck-typed HTTP status of a jira.js ApiError; `undefined` for plain Errors (network failures). */
const httpStatusOf = (error: unknown): number | undefined => {
  const status = (error as null | {status?: unknown})?.status
  return typeof status === 'number' && status >= 200 ? status : undefined
}

const isTerminalTaskStatus = (status: string | undefined): boolean =>
  status !== undefined && TERMINAL_TASK_STATUSES.has(status)

/**
 * Jira's own rejection text from a parsed error body: its `errorMessages`
 * followed by its per-field errors. `undefined` when the body carries none.
 */
const jiraErrorDetails = (error: unknown): string | undefined => {
  const body = (error as null | {body?: unknown})?.body
  if (typeof body !== 'object' || body === null) return undefined
  const {errorMessages, errors} = body as {errorMessages?: unknown; errors?: unknown}
  const parts: string[] = []
  if (Array.isArray(errorMessages)) parts.push(...errorMessages.map(String))
  if (typeof errors === 'object' && errors !== null) {
    parts.push(
      ...Object.entries(errors as Record<string, unknown>).map(([field, message]) => `${field}: ${String(message)}`),
    )
  }

  const joined = parts.join('; ')
  return joined === '' ? undefined : joined
}

/**
 * The parts of a raw issue payload the move reads. ADF field values stay
 * unconverted so requested values can be compared against what landed; the
 * numeric `id` is what every later read uses, since the key changes on a move.
 */
type RawIssue = {
  fields?: Record<string, unknown> & {
    issuetype?: {id?: string; name?: string}
    project?: {id?: string; key?: string}
    status?: {id?: string; name?: string}
  }
  id?: string
  key?: string
}

type ProjectRef = {id?: string; key?: string; name?: string}

/**
 * One target-mandatory-field value of the bulk-move wire contract: either the
 * raw array form (`value` is a list of strings, `type` omitted) or the
 * structured form (`type` is `adf` for rich-text documents or `raw` for other
 * JSON, and `value` is an object). Both carry `retain: true` — the supplied
 * value wins over the source issue's own.
 */
type MoveFieldValue =
  {retain: true; type: 'adf' | 'raw'; value: Record<string, unknown>} | {retain: true; value: string[]}

/** One entry of the bulk-move payload's `targetToSourcesMapping` record. */
type MoveTargetMapping = {
  inferClassificationDefaults: boolean
  inferFieldDefaults: boolean
  inferStatusDefaults: boolean
  inferSubtaskTypeDefault: boolean
  issueIdsOrKeys: string[]
  targetMandatoryFields?: Array<{fields: Record<string, MoveFieldValue>}>
  targetStatus?: Array<{statuses: Record<string, string[]>}>
}

/** Destination parameters of a move, all resolved against the destination project. */
export type MoveIssueOptions = {
  /** Values for mandatory fields of the destination project, keyed by field ID. */
  fields?: Record<string, unknown>
  /** Issue type ID or exact name in the destination project; omitted keeps the source type when available. */
  issuetype?: string
  /** Destination project key or ID. */
  project: string
  /** Status ID or exact name in the destination project; the current status is mapped to it in the same move. */
  status?: string
}

/**
 * Clock and pacing controls for {@link JiraApi.moveIssue}. Tests inject both so
 * no test ever waits a real polling budget. Not a CLI flag, and the client
 * wrapper never passes it.
 */
export type MoveIssueTiming = {
  /** Total polling budget in milliseconds. Default: 90_000. */
  budgetMs?: number
  /** Delay between queue polls in milliseconds. Default: 3_000. */
  intervalMs?: number
  /** Wall clock. Default: `Date.now`. */
  now?: () => number
  /** Pacer. Default: a `setTimeout` promise. */
  sleep?: (ms: number) => Promise<void>
}

/**
 * Resolve an ID-or-name reference to exactly one item: IDs first, then exact
 * names. Zero matches names the alternatives; several matches are rejected —
 * picking one silently would send the move somewhere the user did not ask for.
 */
function pickByRef<T extends {id?: string; name?: string}>(ref: string, items: T[], what: string, where: string): T {
  const byId = items.filter((item) => item.id === ref)
  if (byId.length === 1) return byId[0]
  const byName = items.filter((item) => item.name === ref)
  if (byName.length > 1) {
    throw new Error(`Multiple ${what}s are named "${ref}" ${where}; pass the ${what} ID instead`)
  }

  if (byName.length === 1) return byName[0]
  throw new Error(`${what.charAt(0).toUpperCase() + what.slice(1)} "${ref}" not found ${where}`)
}

/**
 * JSON-parse string field values that look like JSON, mirroring createIssue:
 * a value that parses becomes structured; anything else stays text and is
 * turned into an ADF document when the payload is built.
 */
function parseFieldValue(value: unknown): unknown {
  if (typeof value !== 'string') return value
  const trimmed = value.trim()
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return value
  try {
    return JSON.parse(trimmed)
  } catch {
    // If parsing fails, keep the original string value
    return value
  }
}

/**
 * Encode one mandatory-field value for the bulk-move payload.
 *
 * Text — plain or Markdown — goes over as an ADF document (the same conversion
 * issue creation uses); an explicit ADF document is never double-wrapped; other
 * JSON objects keep their structure as `raw`; scalars and string arrays use the
 * raw array form. `retain: true` is always set so the supplied value wins over
 * the source issue's own. Nothing is content-checked here: whether the value
 * satisfies Jira's field configuration is Jira's call, made at submit time.
 */
function moveFieldValue(key: string, value: unknown): MoveFieldValue {
  if (typeof value === 'string') {
    return {retain: true, type: 'adf', value: markdownToAdfDocument(value) as unknown as Record<string, unknown>}
  }

  if (isAdfDocument(value)) return {retain: true, type: 'adf', value: value as unknown as Record<string, unknown>}
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return {retain: true, type: 'raw', value: value as Record<string, unknown>}
  }

  if (Array.isArray(value) && value.every((item) => typeof item === 'string')) return {retain: true, value}
  if (typeof value === 'number' || typeof value === 'boolean') return {retain: true, value: [String(value)]}
  if (Array.isArray(value)) {
    return {retain: true, value: value.map((item) => (typeof item === 'string' ? item : JSON.stringify(item)))}
  }

  throw new Error(`Field "${key}" has no value; a mandatory field cannot be set to nothing`)
}

/**
 * The single-target bulk-move payload.
 *
 * Wire contract (jira.js 6.4 `submitBulkMove`, `POST /rest/api/3/bulk/issues/move`):
 * each `targetToSourcesMapping` key concatenates `<project ID or key>,<issueType
 * ID>[,<parent>]`, and its value carries the issues to move plus per-target
 * defaults. Jira applies default status/field handling unless overridden: an
 * explicit status mapping needs `inferStatusDefaults: false` and supplied
 * mandatory fields need `inferFieldDefaults: false`, or the overrides are
 * discarded in favour of the defaults.
 */
function buildMovePayload(input: {
  fields: Record<string, unknown>
  issueId: string
  issueType: IssueTypeWithStatus
  project: ProjectRef
  sourceStatus?: {id?: string; name?: string}
  targetStatus?: {id?: string; name?: string}
}): SubmitBulkMove {
  const mapping: MoveTargetMapping = {
    inferClassificationDefaults: true,
    inferFieldDefaults: Object.keys(input.fields).length === 0,
    inferStatusDefaults: true,
    inferSubtaskTypeDefault: true,
    issueIdsOrKeys: [input.issueId],
  }

  // The move can only map a status it can name: map source → target (by ID, name
  // as fallback) when both sides are known, and leave Jira's defaults in charge
  // otherwise — without the mapping, `inferStatusDefaults` must stay true. A
  // target status without a source reference cannot name the mapping either.
  const sourceStatusRef = input.sourceStatus?.id ?? input.sourceStatus?.name
  const targetStatusRef = input.targetStatus?.id ?? input.targetStatus?.name
  if (sourceStatusRef !== undefined && targetStatusRef !== undefined) {
    mapping.inferStatusDefaults = false
    mapping.targetStatus = [{statuses: {[sourceStatusRef]: [targetStatusRef]}}]
  }

  const fieldEntries = Object.entries(input.fields)
  if (fieldEntries.length > 0) {
    mapping.inferFieldDefaults = false
    mapping.targetMandatoryFields = [
      {fields: Object.fromEntries(fieldEntries.map(([key, value]) => [key, moveFieldValue(key, value)]))},
    ]
  }

  const mappingKey = `${input.project.id ?? input.project.key},${input.issueType.id}`
  return {
    sendBulkNotification: true,
    targetToSourcesMapping: {
      [mappingKey]: mapping,
    },
  }
}

/** True when the re-read issue is in the destination project, by canonical ID with the key as fallback. */
function isIssueInProject(issue: RawIssue, project: ProjectRef): boolean {
  const observedRef = issue.fields?.project
  return (
    (project.id !== undefined && observedRef?.id === project.id) ||
    (project.key !== undefined && observedRef?.key?.toLowerCase() === project.key.toLowerCase())
  )
}

const normalizeComparisonText = (text: string): string => text.replaceAll('\r\n', '\n').trimEnd()

/**
 * The comparable text of a requested rich-text value: read back through the
 * same document→Markdown path the payload sends, so Jira dropping a trailing
 * newline or re-serializing structure never reads as a mismatch. Only plain
 * strings sent as documents use this — raw strings are compared verbatim.
 */
const documentToText = (markdown: string): string =>
  normalizeComparisonText(adfToMarkdown(markdownToAdfDocument(markdown) as unknown as AdfNode))

/**
 * Reduce a requested or landed value to a comparable form. ADF documents
 * compare through their Markdown, so Jira re-serializing a document does not
 * read as a mismatch; plain strings compare exactly, because raw array and
 * raw-object payloads are sent verbatim and two different raw strings must
 * never read as equal. Jira option objects compare by identity — Jira
 * decorates them with `self`/avatar noise and may add the `id` the caller did
 * not send. Everything else compares structurally, key order irrelevant.
 */
function normalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => normalizeValue(item))
  if (isAdfDocument(value)) return normalizeComparisonText(adfToMarkdown(value))
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>
    if (typeof record.id === 'string') {
      return record.child === undefined ? {id: record.id} : {child: normalizeValue(record.child), id: record.id}
    }

    if (typeof record.value === 'string' && Object.keys(record).length > 1) {
      return record.child === undefined
        ? {value: record.value}
        : {child: normalizeValue(record.child), value: record.value}
    }

    const entries = Object.entries(record).map(([key, item]): [string, unknown] => [key, normalizeValue(item)])
    entries.sort(([left], [right]) => (left < right ? -1 : 1))
    return Object.fromEntries(entries)
  }

  return value
}

/** The identifying parts of a Jira option object (`id`/`value`/`child`), without its `self`/avatar noise. */
type OptionIdentity = {child?: OptionIdentity; id?: string; value?: string}

const optionIdentity = (value: unknown): OptionIdentity | undefined => {
  if (typeof value !== 'object' || value === null || isAdfDocument(value)) return undefined
  const record = value as Record<string, unknown>
  const id = typeof record.id === 'string' ? record.id : undefined
  const optionValue = typeof record.value === 'string' ? record.value : undefined
  if (id === undefined && optionValue === undefined) return undefined
  const child = optionIdentity(record.child)
  return child === undefined ? {id, value: optionValue} : {child, id, value: optionValue}
}

/**
 * Jira option objects compare by identity: the same `id` or the same `value`
 * matches, whichever side carries — Jira routinely adds the `id` (and `self`)
 * the caller did not send. A cascading select's `child` must match too when
 * the request names one; a child the request did not name is Jira-side detail.
 */
function isSameOption(requested: unknown, landed: unknown): boolean {
  const requestedOption = optionIdentity(requested)
  const landedOption = optionIdentity(landed)
  if (requestedOption === undefined || landedOption === undefined) return false
  const isIdentityMatch =
    (requestedOption.id !== undefined && requestedOption.id === landedOption.id) ||
    (requestedOption.value !== undefined && requestedOption.value === landedOption.value)
  if (!isIdentityMatch) return false
  return (
    requestedOption.child === undefined ||
    (landedOption.child !== undefined && isSameOption(requestedOption.child, landedOption.child))
  )
}

function isSameValue(requested: unknown, landed: unknown): boolean {
  if (Array.isArray(requested) && Array.isArray(landed)) {
    return requested.length === landed.length && requested.every((item, index) => isSameValue(item, landed[index]))
  }

  // A plain string goes over as a rich-text document, so when the issue read
  // one back, compare the two through their Markdown. Raw strings — array and
  // raw-object payloads are sent verbatim — already compare exactly.
  if (typeof requested === 'string' && isAdfDocument(landed)) {
    return documentToText(requested) === normalizeComparisonText(adfToMarkdown(landed))
  }

  if (JSON.stringify(normalizeValue(requested)) === JSON.stringify(normalizeValue(landed))) return true
  return isSameOption(requested, landed)
}

/**
 * The requested values that did not land on the re-read issue: the issue type,
 * an explicitly requested status, and each supplied field. A missing or
 * unreadable value counts as a mismatch — reporting incomplete is safer than
 * reporting success on evidence Jira never gave.
 */
function collectMismatches(input: {
  fields: Record<string, unknown>
  issue: RawIssue
  issueType: IssueTypeWithStatus
  targetStatus?: {id?: string; name?: string}
}): string[] {
  const mismatches: string[] = []
  const fields = (input.issue.fields ?? {}) as Record<string, unknown>
  const observedType = fields.issuetype as undefined | {id?: string; name?: string}
  if (observedType?.id !== input.issueType.id && observedType?.name !== input.issueType.name)
    mismatches.push('issuetype')

  if (input.targetStatus !== undefined) {
    const observedStatus = fields.status as undefined | {id?: string; name?: string}
    if (observedStatus?.id !== input.targetStatus.id && observedStatus?.name !== input.targetStatus.name) {
      mismatches.push('status')
    }
  }

  for (const [key, requested] of Object.entries(input.fields)) {
    if (!Object.hasOwn(fields, key) || !isSameValue(requested, fields[key])) mismatches.push(key)
  }

  return mismatches
}

/** A plain failed move result that names the issue it is about. */
function moveFailedResult(context: {issueId?: string; originalKey?: string}, message: string): ApiResult {
  return {
    data: {
      ...(context.issueId !== undefined && {issueId: context.issueId}),
      ...(context.originalKey !== undefined && {originalKey: context.originalKey}),
      status: 'failed',
    },
    error: message,
    success: false,
  }
}

/**
 * The failed result for a rejected request, carrying Jira's own field errors:
 * `errorToApiResult()`'s message when it already contains them, its message
 * plus the parsed error-body details otherwise.
 */
function moveFailureResult(context: {issueId?: string; originalKey?: string}, error: unknown): ApiResult {
  const base = errorToApiResult(error)
  const detail = jiraErrorDetails(error)
  const message = String(base.error)
  return moveFailedResult(
    context,
    detail === undefined || message.includes(detail) ? message : `${message} (${detail})`,
  )
}

const projectLabel = (project?: {id?: string; key?: string}): string =>
  project?.key ?? project?.id ?? 'the source project'

/** How the submit step ended: acknowledged with a task, rejected, or ambiguous. */
type MoveSubmission = {
  /** The error for a submission Jira never answered (5xx or transport failure). */
  ambiguousError?: unknown
  /** The error for a submission Jira answered with a 4xx rejection. */
  rejection?: unknown
  /** The queue task ID of an acknowledged submission. */
  taskId?: string
}

/** What the queue and the verification re-read showed after a submission. */
type MoveObservation = {
  /** Whether polling ran out of budget before a terminal task state. */
  didTimeout?: boolean
  /** The re-read issue, when the read succeeded. */
  final?: RawIssue
  /** The error when the verification re-read failed. */
  finalError?: unknown
  /** The last queue progress payload seen before polling ended. */
  progress?: BulkOperationProgress
  /** The error when a queue read failed. */
  queueError?: unknown
  /** The queue task ID, when the submission was acknowledged. */
  taskId?: string
  /** The last queue task status observed, when any was reported. */
  taskStatus?: string
}

/** JSON-parse the string field values that look like JSON, mirroring createIssue. */
function parseFieldValues(fields: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, parseFieldValue(value)]))
}

/** The parts of a move the outcome classifier needs, beyond the observation itself. */
type MoveClassification = {
  destination: ProjectRef
  issueId: string
  issueType: IssueTypeWithStatus
  observation: MoveObservation
  requestedFields: Record<string, unknown>
  source: RawIssue
  targetStatus?: {id?: string; name?: string}
  unacknowledgedError?: unknown
}

/**
 * The move outcome, classified from the queue's last state and the verification
 * re-read. The move is only ever confirmed by the issue being in the destination
 * project — a queue success alone proves nothing, and a queue failure never
 * overrides an observed move.
 */
function classifyMoveOutcome(input: MoveClassification): ApiResult {
  const {observation} = input
  const unacknowledged = input.unacknowledgedError === undefined ? undefined : errorMessage(input.unacknowledgedError)

  if (observation.finalError !== undefined) return unverifiableResult(input, unacknowledged)

  const final = observation.final!
  const data = observedMoveData(input, final)

  if (isIssueInProject(final, input.destination)) return classifyLandedMove(input, final, data, unacknowledged)

  return classifyUnmovedTask(input, data)
}

/** The identifier block every move result carries about the issue it moved. */
function observedMoveData(input: MoveClassification, final: RawIssue): Record<string, unknown> {
  const {observation} = input
  const data: Record<string, unknown> = {issueId: input.issueId, originalKey: input.source.key}
  if (final.key !== undefined) data.key = final.key
  const observedProject = final.fields?.project
  if (observedProject?.key !== undefined || observedProject?.id !== undefined) {
    data.project = observedProject?.key ?? observedProject?.id
  }

  if (observation.taskId !== undefined) data.taskId = observation.taskId
  if (observation.taskStatus !== undefined) data.taskStatus = observation.taskStatus

  return data
}

/** The result when the issue could not be re-read: pending with a task, failed without one. */
function unverifiableResult(input: MoveClassification, unacknowledged?: string): ApiResult {
  const {observation} = input
  if (observation.taskId !== undefined) {
    // The task is known but the outcome cannot be verified: neither success
    // nor failure may be claimed, and the caller must not resubmit.
    return {
      data: {
        issueId: input.issueId,
        originalKey: input.source.key,
        reason: `the move was submitted (task ${observation.taskId}) but the issue could not be re-read to verify it: ${errorMessage(observation.finalError)}`,
        ...(observation.taskStatus !== undefined && {taskStatus: observation.taskStatus}),
        status: 'pending',
        taskId: observation.taskId,
      },
      success: true,
    }
  }

  return moveFailedResult(
    {issueId: input.issueId, originalKey: input.source.key},
    `The move submission was not acknowledged (${unacknowledged}) and the issue could not be re-read (${errorMessage(observation.finalError)})`,
  )
}

/** The re-read issue is in the destination project: moved, or moved with something missing. */
function classifyLandedMove(
  input: MoveClassification,
  final: RawIssue,
  data: Record<string, unknown>,
  unacknowledged?: string,
): ApiResult {
  const mismatches = collectMismatches({
    fields: input.requestedFields,
    issue: final,
    issueType: input.issueType,
    targetStatus: input.targetStatus,
  })
  if (mismatches.length > 0) data.mismatches = mismatches
  data.status = mismatches.length === 0 ? 'moved' : 'moved_incomplete'
  if (unacknowledged !== undefined) {
    data.reason = `the move submission was not acknowledged (${unacknowledged}); the outcome was verified by re-reading the issue`
  }

  return {data, success: true}
}

/** The issue never reached the destination project: what the queue said decides. */
function classifyUnmovedTask(input: MoveClassification, data: Record<string, unknown>): ApiResult {
  const {observation} = input
  const unacknowledged = input.unacknowledgedError === undefined ? undefined : errorMessage(input.unacknowledgedError)
  const sourceLabel = projectLabel(input.source.fields?.project)

  if (observation.taskId === undefined) {
    // The submission was never acknowledged and the fallback re-read found no
    // move. That does not prove Jira will never finish it, so the error says to
    // check before retrying rather than claiming a safe resubmission.
    data.status = 'failed'
    return {
      data,
      error: `The move submission was not acknowledged (${unacknowledged}) and issue ${input.issueId} is still in ${sourceLabel}; the move may still complete later, so check \`jira issue get ${input.issueId}\` before retrying`,
      success: false,
    }
  }

  if (isTerminalTaskStatus(observation.taskStatus)) {
    data.status = 'failed'
    const failureReasons = observation.progress?.failedAccessibleIssues?.[input.issueId]
    return {
      data,
      error: `The move task ${observation.taskId} ended as ${observation.taskStatus}${
        failureReasons === undefined ? '' : `: ${failureReasons.join('; ')}`
      }, and issue ${input.issueId} is still in ${sourceLabel}`,
      success: false,
    }
  }

  // A known task that did not (verifiably) finish: report pending with the task
  // ID rather than guess, and never resubmit the move.
  data.status = 'pending'
  data.reason =
    observation.didTimeout === true
      ? `the queue task was still ${observation.taskStatus ?? 'active'} after the polling budget; check \`jira issue get ${input.issueId}\` later — do not resubmit the move`
      : observation.queueError === undefined
        ? `the queue task has not reached a terminal state; check \`jira issue get ${input.issueId}\` later — do not resubmit the move`
        : `the queue task state could not be read (${errorMessage(observation.queueError)}); check \`jira issue get ${input.issueId}\` later — do not resubmit the move`
  return {data, success: true}
}

/**
 * Jira API Utility Module
 * Provides core Jira API operations with formatting
 */
export class JiraApi {
  private client?: CloudClient
  private readonly config: AuthConfig
  private httpClient?: Client

  constructor(config: AuthConfig) {
    this.config = config
  }

  /**
   * Add an attachment to an issue
   */
  async addAttachment(issueIdOrKey: string, filePath: string): Promise<ApiResult> {
    try {
      // Validate file exists
      if (!fs.existsSync(filePath)) {
        return {
          error: `File not found: ${filePath}`,
          success: false,
        }
      }

      // Check file size (10MB limit, typical for Jira Cloud)
      const stats = fs.statSync(filePath)
      const maxFileSizeBytes = 10 * 1024 * 1024 // 10MB
      if (stats.size > maxFileSizeBytes) {
        return {
          error: `File size (${(stats.size / 1024 / 1024).toFixed(2)}MB) exceeds the 10MB limit`,
          success: false,
        }
      }

      const client = this.getClient()
      const fileContent = fs.readFileSync(filePath)
      const fileName = path.basename(filePath)

      const response = await callJira(async () =>
        client.issueAttachments.addAttachment({
          attachments: {
            content: fileContent,
            filename: fileName,
          },
          issueIdOrKey,
        }),
      )

      return {
        data: response,
        success: true,
      }
    } catch (error: unknown) {
      return errorToApiResult(error)
    }
  }

  /**
   * Add a comment to an issue
   */
  async addComment(issueIdOrKey: string, body: string, parentId?: string): Promise<ApiResult> {
    try {
      // Convert Markdown body to Jira ADF
      const bodyContent = markdownToAdfDocument(body)
      const response = await this.postComment(issueIdOrKey, bodyContent, parentId)

      return {
        data: response,
        success: true,
      }
    } catch (error: unknown) {
      return errorToApiResult(error)
    }
  }

  /**
   * Add a comment with inline media (images/videos) to an issue.
   */
  async addCommentWithMedia(
    issueIdOrKey: string,
    body: string,
    filePaths: string[],
    parentId?: string,
  ): Promise<ApiResult> {
    try {
      // Convert Markdown body to ADF first so we can locate inline image references.
      const bodyContent = markdownToAdfDocument(body)

      // Collect external mediaSingle nodes keyed by basename (produced by ![alt](path) in markdown).
      const externalMediaByBasename = new Map<string, Array<Record<string, unknown>>>()
      this.collectExternalMedia(bodyContent.content ?? [], externalMediaByBasename)

      // Split attach paths: those referenced inline vs. those to append at the end.
      const inlinePaths = filePaths.filter((f) => externalMediaByBasename.has(path.basename(f)))
      const trailingPaths = filePaths.filter((f) => !externalMediaByBasename.has(path.basename(f)))

      // Upload all files in parallel.
      const uploadResults = await Promise.all(
        filePaths.map(async (filePath) => this.addAttachment(issueIdOrKey, filePath)),
      )
      const firstFailure = uploadResults.find((r) => !r.success)
      if (firstFailure) return firstFailure

      // Resolve media UUID for each uploaded file.
      const uuidByPath = new Map<string, string | undefined>()
      await Promise.all(
        filePaths.map(async (filePath, i) => {
          const attachments = uploadResults[i].data as Array<{content?: string; thumbnail?: string}>
          const att = Array.isArray(attachments) ? attachments[0] : undefined
          uuidByPath.set(filePath, await this.resolveMediaUUID(att?.thumbnail, att?.content))
        }),
      )

      // Replace inline external media nodes with resolved file media nodes.
      for (const filePath of inlinePaths) {
        const uuid = uuidByPath.get(filePath)
        if (!uuid) continue
        for (const attrs of externalMediaByBasename.get(path.basename(filePath)) ?? []) {
          delete attrs.url
          delete attrs.alt
          attrs.collection = ''
          attrs.id = uuid
          attrs.type = 'file'
        }
      }

      // Append trailing files (not referenced inline) as mediaSingle blocks at the end.
      bodyContent.content ??= []
      const trailingNodes = bodyContent.content
      for (const filePath of trailingPaths) {
        const uuid = uuidByPath.get(filePath)
        if (!uuid) continue
        trailingNodes.push({
          attrs: {layout: 'center'},
          content: [{attrs: {collection: '', id: uuid, type: 'file'}, type: 'media'}],
          type: 'mediaSingle',
        })
      }

      const response = await this.postComment(issueIdOrKey, bodyContent, parentId)

      return {data: response, success: true}
    } catch (error: unknown) {
      return errorToApiResult(error)
    }
  }

  /**
   * Assigns an issue to a user
   */
  async assignIssue(accountId: string, issueIdOrKey: string): Promise<ApiResult> {
    try {
      const client = this.getClient()
      await callJira(async () => client.issues.assignIssue({accountId, issueIdOrKey}))

      return {
        data: true,
        success: true,
      }
    } catch (error: unknown) {
      return errorToApiResult(error)
    }
  }

  /**
   * Clear client (for cleanup)
   */
  clearClients(): void {
    this.client = undefined
    this.httpClient = undefined
  }

  /**
   * The keys among `keys` whose values must be sent as ADF: `description` always,
   * plus the custom fields whose schema marks them as rich text. Only custom fields
   * trigger a schema lookup, and a failed lookup falls back to `description` alone.
   */
  async getAdfFieldIds(keys: readonly string[]): Promise<Set<string>> {
    const adfFieldIds = new Set<string>(['description'])
    const customFieldIds = keys.filter((k) => k.startsWith('customfield_'))
    if (customFieldIds.length === 0) return adfFieldIds

    try {
      const page = await callJira(async () =>
        this.getClient().issueFields.getFieldsPaginated({id: customFieldIds, type: ['custom']}),
      )
      const adfFields = (page.values ?? []).filter(
        (f) =>
          f.schema?.type === 'any' ||
          f.schema?.custom?.includes('textarea') ||
          f.schema?.custom?.includes('multilinetexteditor'),
      )
      for (const f of adfFields) {
        adfFieldIds.add(f.id)
      }
    } catch {
      // non-fatal — proceed with fallback set
    }

    return adfFieldIds
  }

  /**
   * Create a new issue. `textFields` are sent as literal strings (never JSON-parsed);
   * ADF fields among them (description, rich-text custom fields) are still converted from Markdown.
   */
  async createIssue(fields: Record<string, unknown>, textFields: Record<string, string> = {}): Promise<ApiResult> {
    try {
      const duplicateError = duplicateFieldsError(fields, textFields)
      if (duplicateError) {
        return {error: duplicateError, success: false}
      }

      const client = this.getClient()

      // Parse JSON-encoded strings for individual fields
      const processedFields = Object.fromEntries(
        Object.entries(fields).map(([key, value]) => {
          if (typeof value === 'string') {
            const trimmed = value.trim()
            if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
              try {
                return [key, JSON.parse(trimmed)]
              } catch {
                // If parsing fails, keep the original string value
                return [key, value]
              }
            }
          }

          return [key, value]
        }),
      ) as typeof fields
      // Convert Markdown description to Jira ADF
      if (typeof fields.description === 'string') {
        processedFields.description = markdownToAdfDocument(fields.description)
      }

      // Only text fields get the schema lookup, so --fields keeps sending exactly what it did before.
      const adfFieldIds = await this.getAdfFieldIds(Object.keys(textFields))
      for (const [key, value] of Object.entries(textFields)) {
        processedFields[key] = adfFieldIds.has(key) ? markdownToAdfDocument(value) : value
      }

      const response = await callJira(async () => client.issues.createIssue({fields: processedFields}))

      return {
        data: response,
        success: true,
      }
    } catch (error: unknown) {
      return errorToApiResult(error)
    }
  }

  /**
   * Delete a comment of an issue
   */
  async deleteComment(id: string, issueIdOrKey: string): Promise<ApiResult> {
    try {
      const client = this.getClient()
      await callJira(async () => client.issueComments.deleteComment({id, issueIdOrKey}))

      return {
        data: true,
        success: true,
      }
    } catch (error: unknown) {
      return errorToApiResult(error)
    }
  }

  /**
   * Delete an issue
   */
  async deleteIssue(issueIdOrKey: string): Promise<ApiResult> {
    try {
      const client = this.getClient()
      await callJira(async () => client.issues.deleteIssue({issueIdOrKey}))

      return {
        data: true,
        success: true,
      }
    } catch (error: unknown) {
      return errorToApiResult(error)
    }
  }

  /**
   * Delete a worklog from an issue
   */
  async deleteWorklog(id: string, issueIdOrKey: string): Promise<ApiResult> {
    try {
      const client = this.getClient()
      await callJira(async () => client.issueWorklogs.deleteWorklog({id, issueIdOrKey}))

      return {
        data: true,
        success: true,
      }
    } catch (error: unknown) {
      return errorToApiResult(error)
    }
  }

  /**
   * Performs an issue transition
   */
  async doTransition(issueIdOrKey: string, transitionId: string): Promise<ApiResult> {
    try {
      const client = this.getClient()
      await callJira(async () => client.issues.doTransition({issueIdOrKey, transition: {id: transitionId}}))

      return {
        data: true,
        success: true,
      }
    } catch (error: unknown) {
      return errorToApiResult(error)
    }
  }

  /**
   * Link two issues with an issue link type. The outward issue is the one the
   * link type describes: "PROJ-1 blocks PROJ-2" is outward=PROJ-1, inward=PROJ-2.
   * Each argument may be an issue key or a numeric issue ID. POST /issueLink
   * gives the outward wording to the issue sent as inwardIssue, so the two are
   * swapped when sent. Jira adds the optional comment to that inwardIssue,
   * i.e. the first argument.
   */
  async linkIssues(
    outwardIssueIdOrKey: string,
    inwardIssueIdOrKey: string,
    linkTypeName: string,
    comment?: string,
  ): Promise<ApiResult> {
    try {
      const client = this.getClient()
      await callJira(async () =>
        client.issueLinks.linkIssues({
          comment: comment === undefined ? undefined : {body: markdownToAdfDocument(comment)},
          inwardIssue: issueRef(outwardIssueIdOrKey),
          outwardIssue: issueRef(inwardIssueIdOrKey),
          type: {name: linkTypeName},
        }),
      )

      return {
        data: true,
        success: true,
      }
    } catch (error: unknown) {
      return errorToApiResult(error)
    }
  }

  /**
   * Download attachment from an issue
   */
  async downloadAttachment(issueIdOrKey: string, attachmentId: string, outputPath?: string): Promise<ApiResult> {
    try {
      const client = this.getClient()

      // Get attachment metadata
      const attachment = await callJira(async () => client.issueAttachments.getAttachment({id: attachmentId}))

      if (!attachment.content) {
        return {
          error: `ERROR: Attachment ${attachmentId} has no content URL`,
          success: false,
        }
      }

      const authHeader = buildAuthHeader(this.config)

      // Download the attachment content
      const response = await fetch(attachment.content, {
        headers: {
          Authorization: authHeader,
        },
      })

      if (!response.ok) {
        return {
          error: `ERROR: Failed to download attachment: ${response.status} ${response.statusText}`,
          success: false,
        }
      }

      // Determine output filename
      const filename = attachment.filename ?? `${issueIdOrKey}-${attachmentId}`
      const finalPath = outputPath ?? path.join(process.cwd(), filename)

      // Save to file
      const buffer = Buffer.from(await response.arrayBuffer())
      fs.writeFileSync(finalPath, buffer)

      return {
        data: {
          attachmentId: attachment.id,
          filename: attachment.filename,
          mimeType: attachment.mimeType,
          savedTo: finalPath,
          size: attachment.size,
        },
        success: true,
      }
    } catch (error: unknown) {
      return errorToApiResult(error)
    }
  }

  /**
   * List users that can be assigned to an issue
   */
  async findAssignableUsers(issueKey: string, query?: string): Promise<ApiResult> {
    try {
      const client = this.getClient()
      const users = await callJira(async () => client.userSearch.findAssignableUsers({issueKey, query}))

      return {
        data: users,
        success: true,
      }
    } catch (error: unknown) {
      return errorToApiResult(error)
    }
  }

  /**
   * Get or create Jira client
   */
  getClient(): CloudClient {
    this.client ??= createCloudClient(this.getHttpClient())

    return this.client
  }

  /**
   * Get or create the shared transport used by every generated API surface.
   *
   * One client means one set of credentials and, under OAuth 2.0, one token state —
   * and it is what raw `sendRequest` calls go through for the endpoints the generated
   * surface does not cover.
   */
  private getHttpClient(): Client {
    if (this.httpClient) {
      return this.httpClient
    }

    configureFetchProxy(this.config.host!)

    this.httpClient = createClient({
      auth: this.config.email
        ? {apiToken: this.config.apiToken, email: this.config.email, type: 'basic'}
        : {token: this.config.apiToken, type: 'bearer'},
      host: this.config.host!,
    })

    return this.httpClient
  }

  /**
   * Get issue details
   */
  async getIssue(issueIdOrKey: string): Promise<ApiResult> {
    try {
      const client = this.getClient()
      const issue = await callJira(async () => client.issues.getIssue({issueIdOrKey}))
      await this.loadAllComments(issueIdOrKey, issue)

      processIssueRenderedAndFields(issue)

      return {
        data: issue,
        success: true,
      }
    } catch (error: unknown) {
      return errorToApiResult(error)
    }
  }

  /**
   * The comment list embedded in an issue is capped by Jira. When it is
   * truncated (`total > comments.length`), page the comment endpoint so every
   * comment is returned, oldest first.
   */
  private async loadAllComments(issueIdOrKey: string, issue: Issue): Promise<void> {
    const comment = (issue.fields as undefined | {comment?: {comments?: unknown[]; total?: number}})?.comment
    if (!comment || !Array.isArray(comment.comments) || (comment.total ?? 0) <= comment.comments.length) return

    const client = this.getClient()
    const comments: unknown[] = []
    for (;;) {
      // eslint-disable-next-line no-await-in-loop
      const page = await callJira(async () =>
        client.issueComments.getComments({
          issueIdOrKey,
          maxResults: 100,
          orderBy: 'created',
          startAt: comments.length,
        }),
      )
      const values = page.comments ?? []
      comments.push(...values)
      // A page without `total` falls back to the embedded total, so paging does not stop after one page.
      if (values.length === 0 || comments.length >= (page.total ?? comment.total ?? 0)) break
    }

    // Keep Jira's total rather than the fetched count, so a short read stays visible.
    comment.comments = comments
    comment.total = Math.max(comment.total ?? 0, comments.length)
    Object.assign(comment, {maxResults: comments.length, startAt: 0})
  }

  /**
   * Get development detail for an issue (branches, commits, pull requests)
   */
  async getIssueDevelopment(issueId: string, applicationType: string, dataType: string): Promise<ApiResult> {
    try {
      // No generated client method covers this endpoint, so the request goes through fetch
      // directly — which means the proxy dispatcher has to be installed here, rather than
      // by the transport this method never builds.
      configureFetchProxy(this.config.host!)

      const authHeader = buildAuthHeader(this.config)
      const url = `${this.config.host}/rest/dev-status/latest/issue/detail?issueId=${issueId}&applicationType=${applicationType}&dataType=${dataType}`
      const res = await fetch(url, {
        headers: {
          Authorization: authHeader,
          'Content-Type': 'application/json',
        },
      })

      if (!res.ok) {
        return {
          error: `HTTP ${res.status}: ${res.statusText}`,
          success: false,
        }
      }

      const data = await res.json()
      return {
        data,
        success: true,
      }
    } catch (error: unknown) {
      return errorToApiResult(error)
    }
  }

  /**
   * Get worklogs for an issue (ordered by created time)
   */
  async getIssueWorklog(issueIdOrKey: string, maxResults = 10, startAt?: number): Promise<ApiResult> {
    try {
      const client = this.getClient()
      const worklogs = await callJira(async () =>
        client.issueWorklogs.getIssueWorklog({
          issueIdOrKey,
          maxResults,
          startAt,
        }),
      )

      return {
        data: worklogs,
        success: true,
      }
    } catch (error: unknown) {
      return errorToApiResult(error)
    }
  }

  /**
   * Get project details
   */
  async getProject(projectIdOrKey: string): Promise<ApiResult> {
    try {
      const client = this.getClient()
      const project = await callJira(async () => client.projects.getProject({projectIdOrKey}))

      return {
        data: project,
        success: true,
      }
    } catch (error: unknown) {
      return errorToApiResult(error)
    }
  }

  /**
   * Get transitions that can be performed by the user on an issue
   */
  async getTransitions(issueIdOrKey: string): Promise<ApiResult> {
    try {
      const client = this.getClient()
      const transitions = await callJira(async () => client.issues.getTransitions({issueIdOrKey}))

      return {
        data: transitions,
        success: true,
      }
    } catch (error: unknown) {
      return errorToApiResult(error)
    }
  }

  /**
   * Get user information
   */
  async getUser(accountId?: string, query?: string): Promise<ApiResult> {
    try {
      const client = this.getClient()

      if (accountId === undefined && query === undefined) {
        const currentUser = await callJira(async () => client.myself.getCurrentUser())
        return {
          data: currentUser,
          success: true,
        }
      }

      const users = await callJira(async () => client.userSearch.findUsers({accountId, query}))

      if (users) {
        // accountId identifies a single user, so unwrap it; a text query can match
        // several users, so return every match instead of silently keeping just the first.
        return {
          data: accountId === undefined ? users : (users[0] ?? null),
          success: true,
        }
      }

      const user = await callJira(async () => client.myself.getCurrentUser())
      return {
        data: user,
        success: true,
      }
    } catch (error: unknown) {
      return errorToApiResult(error)
    }
  }

  /**
   * List all projects
   */
  async listProjects(): Promise<ApiResult> {
    try {
      const client = this.getClient()
      const response = await callJira(async () => client.projects.searchProjects())

      // Simplify project data for display
      const projects = response.values || []
      const simplifiedProjects = projects.map(
        (p: {id?: string; key?: string; name?: string; projectTypeKey?: string}) => ({
          id: p.id,
          key: p.key,
          name: p.name,
          projectTypeKey: p.projectTypeKey,
        }),
      )

      return {
        data: simplifiedProjects,
        success: true,
      }
    } catch (error: unknown) {
      return errorToApiResult(error)
    }
  }

  /**
   * Move an issue to another project through Jira's bulk-move endpoint.
   *
   * The sequence: read the source issue, resolve the destination identifiers
   * against the destination project's metadata, submit exactly one move, poll
   * the queue task to a terminal state within the polling budget, then re-read
   * the issue — by its numeric ID, since the key changes — and classify the
   * outcome as `moved`, `moved_incomplete`, `failed` or `pending`.
   *
   * `timing` exists for tests only: it injects the clock and the pacer so no
   * test ever waits a real polling budget. The client wrapper never passes it.
   */
  async moveIssue(issueIdOrKey: string, options: MoveIssueOptions, timing: MoveIssueTiming = {}): Promise<ApiResult> {
    const intervalMs = timing.intervalMs ?? MOVE_POLL_INTERVAL_MS
    const fieldKeys = Object.keys(options.fields ?? {})
    const requestedFields = parseFieldValues(options.fields ?? {})

    try {
      // 1. Source snapshot — raw, so ADF values stay comparable and no comment paging runs.
      const source = await this.readIssueSnapshot(issueIdOrKey, fieldKeys)
      if (source.id === undefined) {
        return moveFailedResult(
          {originalKey: source.key},
          `Jira did not report an ID for issue ${issueIdOrKey}, so the move could not be verified afterwards`,
        )
      }

      const issueId = source.id

      // 2. Resolve the destination identifiers. Same project fails before any move is submitted.
      const destination = await this.resolveDestinationProject(source, options.project)
      const issueType = await this.resolveDestinationIssueType(destination, options.issuetype, source)
      const targetStatus =
        options.status === undefined ? undefined : resolveDestinationStatus(issueType, options.status)

      // 3. Build and submit the single move.
      const submission = await this.submitMove(
        buildMovePayload({
          fields: requestedFields,
          issueId,
          issueType,
          project: destination,
          sourceStatus: source.fields?.status,
          targetStatus,
        }),
      )
      if (submission.rejection !== undefined) {
        // Jira rejected the move (4xx): surface its own message, with no polling
        // and no re-read — the request was answered, not lost.
        return moveFailureResult({issueId, originalKey: source.key}, submission.rejection)
      }

      // 4./5. Wait out the queue task (or, unacknowledged, one fallback wait),
      // re-read the issue, and classify what landed.
      return await this.settleMove({
        destination,
        fieldKeys,
        intervalMs,
        issueId,
        issueType,
        requestedFields,
        source,
        submission,
        targetStatus,
        timing: {
          budgetMs: timing.budgetMs ?? MOVE_POLL_BUDGET_MS,
          now: timing.now ?? Date.now,
          sleep: timing.sleep ?? defaultSleep,
        },
      })
    } catch (error: unknown) {
      return errorToApiResult(error)
    }
  }

  /**
   * Search issues using JQL
   */
  async searchIssues(jql: string, maxResults = 10, nextPageToken?: string, fields?: string[]): Promise<ApiResult> {
    try {
      const finalFields = [...new Set<string>([...(fields ?? []), ...defaultFields])]
      const client = this.getClient()
      const result = await callJira(async () =>
        client.issueSearch.searchAndReconsileIssuesUsingJql({
          failFast: true,
          fields: finalFields,
          jql,
          maxResults,
          nextPageToken,
        }),
      )

      if (result.issues) {
        for (const issue of result.issues) {
          try {
            processIssueRenderedAndFields(issue)
          } catch {
            // Ignore processing errors for individual issues
          }
        }
      }

      return {
        data: {issues: result.issues, nextPageToken: result.nextPageToken},
        success: true,
      }
    } catch (error: unknown) {
      return errorToApiResult(error)
    }
  }

  /**
   * Test Jira API connection
   */
  async testConnection(): Promise<ApiResult> {
    try {
      const client = this.getClient()
      const serverInfo = await callJira(async () => client.serverInfo.getServerInfo())
      const currentUser = await callJira(async () => client.myself.getCurrentUser())

      return {
        data: {currentUser, serverInfo},
        success: true,
      }
    } catch (error: unknown) {
      return errorToApiResult(error)
    }
  }

  /**
   * Update a comment of an issue
   */
  async updateComment(id: string, issueIdOrKey: string, body: string): Promise<ApiResult> {
    try {
      const client = this.getClient()
      // Convert Markdown body to Jira ADF
      const bodyContent = markdownToAdfDocument(body)

      const response = await callJira(async () =>
        client.issueComments.updateComment({
          body: {body: bodyContent},
          id,
          issueIdOrKey,
        }),
      )

      return {
        data: response,
        success: true,
      }
    } catch (error: unknown) {
      return errorToApiResult(error)
    }
  }

  /**
   * Update an existing issue. `textFields` are sent as literal strings (never JSON-parsed);
   * ADF fields among them are still converted from Markdown.
   */
  async updateIssue(
    issueIdOrKey: string,
    fields: Record<string, unknown>,
    textFields: Record<string, string> = {},
  ): Promise<ApiResult> {
    try {
      const duplicateError = duplicateFieldsError(fields, textFields)
      if (duplicateError) {
        return {error: duplicateError, success: false}
      }

      const client = this.getClient()

      const adfFieldIds = await this.getAdfFieldIds([...Object.keys(fields), ...Object.keys(textFields)])

      const processedFields = Object.fromEntries(
        Object.entries(fields).map(([key, value]) => {
          if (typeof value === 'string') {
            const trimmed = value.trim()
            if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
              try {
                return [key, JSON.parse(trimmed)]
              } catch {
                // fall through to plain string / ADF conversion below
              }
            }

            if (adfFieldIds.has(key)) {
              return [key, markdownToAdfDocument(value)]
            }
          }

          return [key, value]
        }),
      ) as typeof fields

      for (const [key, value] of Object.entries(textFields)) {
        processedFields[key] = adfFieldIds.has(key) ? markdownToAdfDocument(value) : value
      }

      await callJira(async () => client.issues.editIssue({fields: processedFields, issueIdOrKey}))

      return {
        data: true,
        success: true,
      }
    } catch (error: unknown) {
      return errorToApiResult(error)
    }
  }

  /**
   * Walk ADF nodes and collect external mediaSingle nodes
   * (from ![alt](url) markdown images)
   */
  private collectExternalMedia(
    nodes: Array<Record<string, unknown>>,
    map: Map<string, Array<Record<string, unknown>>>,
  ): void {
    for (const node of nodes) {
      const content = node.content as Array<Record<string, unknown>> | undefined
      const media = node.type === 'mediaSingle' ? content?.[0] : undefined
      const attrs = media?.type === 'media' ? (media.attrs as Record<string, unknown> | undefined) : undefined

      if (attrs?.type === 'external' && typeof attrs.url === 'string') {
        const base = path.basename(attrs.url)
        const list = map.get(base) ?? []
        list.push(attrs)
        if (!map.has(base)) map.set(base, list)
        continue
      }

      if (content) this.collectExternalMedia(content, map)
    }
  }

  /**
   * POST a comment, keeping `parentId` on the wire for threaded replies.
   *
   * The generated `issueComments.addComment` builds its request body from the fields it
   * declares, and `parentId` is not one of them — a reply sent through it would silently
   * become a top-level comment. Send that case through the shared transport instead.
   */
  private async postComment(issueIdOrKey: string, body: Document, parentId?: string): Promise<unknown> {
    if (!parentId) {
      return callJira(async () => this.getClient().issueComments.addComment({body, issueIdOrKey}))
    }

    return callJira(async () =>
      this.getHttpClient().sendRequest({
        body: {body, parentId},
        method: 'POST',
        url: `/rest/api/3/issue/${issueIdOrKey}/comment`,
      }),
    )
  }

  /**
   * Add a worklog to an issue
   */
  async worklog(issueIdOrKey: string, started: string, timeSpent: string, body?: string): Promise<ApiResult> {
    try {
      const client = this.getClient()
      // Convert Markdown body to Jira ADF
      const bodyContent = body ? markdownToAdfDocument(body) : undefined

      const response = await callJira(async () =>
        client.issueWorklogs.addWorklog({
          comment: bodyContent,
          issueIdOrKey,
          started,
          timeSpent,
        }),
      )

      return {
        data: response,
        success: true,
      }
    } catch (error: unknown) {
      return errorToApiResult(error)
    }
  }

  /**
   * Resolve Media UUID for an attachment by following
   * the proxy redirect to api.media.atlassian.com
   *
   * Returns null if the UUID cannot be determined
   * (e.g. non-media files with no thumbnail)
   */
  private async resolveMediaUUID(thumbnailUrl?: string, contentUrl?: string): Promise<string | undefined> {
    const tryUrl = async (proxyUrl: string): Promise<string | undefined> => {
      try {
        const authHeader = buildAuthHeader(this.config)
        const res = await fetch(proxyUrl, {
          headers: {Authorization: authHeader},
        })
        // Final URL after redirect: https://api.media.atlassian.com/file/{UUID}/...
        const match = /\/file\/([0-9a-f-]{36})\//i.exec(res.url)
        return match ? match[1] : undefined
      } catch {
        return undefined
      }
    }

    return (thumbnailUrl && (await tryUrl(thumbnailUrl))) || (contentUrl && (await tryUrl(contentUrl))) || undefined
  }

  /**
   * Poll a bulk-queue task until a terminal state or the budget runs out, with
   * the last sleep capped to the time left. `CANCEL_REQUESTED` keeps the loop
   * going — a cancellation request can arrive too late and the move may still
   * complete — and an unknown status never implies success: polling stays
   * bounded and whatever Jira reported is exposed to the caller.
   */
  private async pollMoveTask(
    taskId: string,
    timing: {deadline: number; intervalMs: number; now: () => number; sleep: (ms: number) => Promise<void>},
  ): Promise<{didTimeout: boolean; progress?: BulkOperationProgress; queueError?: unknown; taskStatus?: string}> {
    let progress: BulkOperationProgress | undefined
    let queueError: unknown
    let didTimeout = false

    while (true) {
      const remaining = timing.deadline - timing.now()
      if (remaining <= 0) {
        didTimeout = true
        break
      }

      try {
        // eslint-disable-next-line no-await-in-loop -- poll until terminal or out of budget
        progress = await callJira(async () =>
          // Each queue read is bounded by the time left, so a hung transport cannot
          // stretch the whole command past the budget.
          this.getClient().issueBulkOperations.getBulkOperationProgress(
            {taskId},
            {signal: AbortSignal.timeout(remaining)},
          ),
        )
      } catch (error: unknown) {
        // A failed queue read is not a failed move: the caller verifies the issue
        // itself, and the task ID stays available for a manual check.
        queueError = error
        break
      }

      // A terminal state ends polling immediately — no further sleep is spent on it.
      if (isTerminalTaskStatus(progress.status)) break

      const wait = Math.min(timing.intervalMs, timing.deadline - timing.now())
      if (wait <= 0) {
        didTimeout = true
        break
      }

      // eslint-disable-next-line no-await-in-loop -- poll until terminal or out of budget
      await timing.sleep(wait)
    }

    return {didTimeout, progress, queueError, taskStatus: progress?.status}
  }

  /**
   * Submit exactly one move. A 4xx rejection is definite — Jira answered, so
   * nothing is polled or re-read. A 5xx or transport failure is ambiguous: the
   * POST may still have been accepted, so the caller resolves it by observing
   * the issue, never by resubmitting.
   */
  private async submitMove(payload: SubmitBulkMove): Promise<MoveSubmission> {
    try {
      const submitted = (await callJira(async () => this.getClient().issueBulkOperations.submitBulkMove(payload))) as
        SubmittedBulkOperation | undefined
      return {taskId: submitted?.taskId}
    } catch (error: unknown) {
      const status = httpStatusOf(error)
      if (status !== undefined && status < 500) return {rejection: error}
      return {ambiguousError: error}
    }
  }

  /**
   * Wait out a move and report it: poll the queue task when the submission was
   * acknowledged (one fallback wait otherwise), re-read the issue by numeric
   * ID, and classify what landed.
   */
  private async settleMove(input: {
    destination: ProjectRef
    fieldKeys: string[]
    intervalMs: number
    issueId: string
    issueType: IssueTypeWithStatus
    requestedFields: Record<string, unknown>
    source: RawIssue
    submission: MoveSubmission
    targetStatus?: {id?: string; name?: string}
    timing: {budgetMs: number; now: () => number; sleep: (ms: number) => Promise<void>}
  }): Promise<ApiResult> {
    const observation: MoveObservation = {taskId: input.submission.taskId}

    if (observation.taskId === undefined) {
      // The submission was never acknowledged: the single hedge against an
      // in-flight POST is one wait before the verification read.
      await input.timing.sleep(input.intervalMs)
    } else {
      const poll = await this.pollMoveTask(observation.taskId, {
        deadline: input.timing.now() + input.timing.budgetMs,
        intervalMs: input.intervalMs,
        now: input.timing.now,
        sleep: input.timing.sleep,
      })
      observation.didTimeout = poll.didTimeout
      observation.progress = poll.progress
      observation.queueError = poll.queueError
      observation.taskStatus = poll.taskStatus
    }

    // Verify by re-reading the issue — always by numeric ID, since the key changes.
    try {
      observation.final = await this.readIssueSnapshot(input.issueId, input.fieldKeys)
    } catch (error: unknown) {
      observation.finalError = error
    }

    return classifyMoveOutcome({
      destination: input.destination,
      issueId: input.issueId,
      issueType: input.issueType,
      observation,
      requestedFields: input.requestedFields,
      source: input.source,
      targetStatus: input.targetStatus,
      unacknowledgedError: input.submission.ambiguousError,
    })
  }

  /**
   * A raw issue read through the shared transport: only the fields the move
   * needs, with every ADF value left unconverted so requested values can be
   * compared against what landed. Unlike `getIssue`, no comment paging and no
   * Markdown conversion run over the payload.
   */
  private async readIssueSnapshot(issueIdOrKey: string, extraFields: readonly string[]): Promise<RawIssue> {
    const fields = [...new Set(['id', 'issuetype', 'key', 'project', 'status', ...extraFields])]
    return callJira(async () =>
      this.getHttpClient().sendRequest({
        method: 'GET',
        searchParams: {fields: fields.join(',')},
        url: `/rest/api/3/issue/${encodeURIComponent(issueIdOrKey)}`,
      }),
    )
  }

  /**
   * Fetch the destination project and fail before submitting when the issue is
   * already there. Any identifier Jira accepts (key or ID) is allowed; the
   * project's canonical ID names the destination on the wire.
   */
  private async resolveDestinationProject(source: RawIssue, projectRef: string): Promise<ProjectRef> {
    const project = (await callJira(async () =>
      this.getClient().projects.getProject({projectIdOrKey: projectRef}),
    )) as ProjectRef
    const sourceProject = source.fields?.project
    const isSameProject =
      (project.id !== undefined && project.id === sourceProject?.id) ||
      (project.key !== undefined && project.key.toLowerCase() === sourceProject?.key?.toLowerCase())
    if (isSameProject) {
      throw new Error(
        `Issue ${source.key ?? source.id} is already in project ${project.key ?? project.id}; nothing to move`,
      )
    }

    return project
  }

  /**
   * The destination issue type, resolved by ID or exact name against the
   * destination project's metadata (which also carries each type's statuses,
   * used for the status mapping). Without a request the source type is kept —
   * but only when the destination offers it: guessing a different type silently
   * would move the issue somewhere the user did not ask for.
   */
  private async resolveDestinationIssueType(
    project: ProjectRef,
    requested: string | undefined,
    source: RawIssue,
  ): Promise<IssueTypeWithStatus> {
    const where = `in destination project ${project.key ?? project.id}`
    const types = await callJira(async () =>
      this.getClient().projects.getAllStatuses({projectIdOrKey: project.id ?? project.key!}),
    )
    if (!Array.isArray(types)) {
      throw new TypeError(`Could not read the issue types of destination project ${project.key ?? project.id}`)
    }

    if (requested !== undefined) {
      return pickByRef(requested, types, 'issue type', `${where}: ${types.map((type) => type.name).join(', ')}`)
    }

    const sourceType = source.fields?.issuetype
    let kept: IssueTypeWithStatus | undefined
    if (sourceType?.id !== undefined) {
      kept = types.find((type) => type.id === sourceType.id)
    }

    if (kept === undefined && sourceType?.name !== undefined) {
      kept = types.find((type) => type.name === sourceType.name)
    }

    if (kept === undefined) {
      throw new Error(
        `Issue type "${sourceType?.name ?? sourceType?.id}" is not available ${where}; pass --issuetype with one of: ${types.map((type) => type.name).join(', ')}`,
      )
    }

    return kept
  }
}

/**
 * The destination status resolved against the selected issue type's own
 * statuses — the only statuses a move into this type can land on.
 */
function resolveDestinationStatus(issueType: IssueTypeWithStatus, requested: string): {id?: string; name?: string} {
  const statuses = issueType.statuses ?? []
  return pickByRef(requested, statuses, 'status', `for issue type ${issueType.name} (${issueType.id})`)
}
