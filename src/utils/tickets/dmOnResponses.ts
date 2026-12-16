import {
  ActionRowBuilder,
  APIMessageTopLevelComponent,
  ButtonBuilder,
  ButtonStyle,
  Client,
  ComponentType,
  ContainerBuilder,
  EmbedBuilder,
  Message,
  MessageFlags,
  TextDisplayBuilder,
  ThreadChannel,
} from 'discord.js'
import { channelIds, roleIds } from '../../globals'
import { COMPONENTS_V2_FLAGS, createTextPanel } from '../componentsV2'
import { getMongoDatabase } from '../db/mongo'
import {
  loadMongoBackedJson,
  saveMongoBackedJson,
} from '../db/mongoBackedJsonStore'

type TicketPendingReminder = {
  dueAt: number
  messageUrl: string
  responderName: string
}

type DmDeliveryState = 'active' | 'failed'

type TicketDmDeliveryStatus = {
  state: DmDeliveryState
  attemptedAt: number
  reason?: string
}

type TicketDmPreference = {
  openerId: string
  enabled: boolean
  toggleMessageUrl?: string
  awaitingOpenerResponse?: boolean
  pendingReminder?: TicketPendingReminder
  pendingReminderClaimedAt?: number
  lastDmDeliveryStatus?: TicketDmDeliveryStatus
}

type PersistedTicketDmPreferences = Record<string, TicketDmPreference>

type PersistedTicketDmPreferencesStore = {
  threads: PersistedTicketDmPreferences
  userDefaults: Record<string, boolean>
}

type TicketDmResponsesScope = 'ticket' | 'global'

const TICKET_DM_PREFS_STORE_KEY = 'ticket-dm-responses'
const APP_DATA_COLLECTION_NAME = 'appData'
const DM_DEBUG_CHANNEL_ID = '396848636081733632'

const STAFF_RESPONSE_REMINDER_DELAY_MS = 5 * 60_000
const DM_QUEUE_SPACING_MS = 1_000
const DM_ISSUE_DEDUPE_WINDOW_MS = 6 * 60 * 60_000
const PENDING_REMINDER_CLAIM_TTL_MS = 2 * 60_000
const EXPECTED_DM_DELIVERY_ERROR_CODES = new Set([50007, 50278])
const EXPECTED_DM_DELIVERY_ERROR_PATTERNS = [
  /cannot send messages to this user/i,
  /no mutual guilds/i,
]

const ticketDmPreferences = new Map<string, TicketDmPreference>()
const openerDmDefaults = new Map<string, boolean>()
const pendingReminderTimers = new Map<string, NodeJS.Timeout>()
const recentlyReportedDmIssues = new Map<string, number>()
const threadReminderChains = new Map<string, Promise<void>>()

let initPromise: Promise<void> | null = null
let writeChain: Promise<void> = Promise.resolve()
let dmQueue: Promise<void> = Promise.resolve()
let runtimeClient: Client | null = null

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

async function isStaffMessage(message: Message): Promise<boolean> {
  if (!message.inGuild()) return false

  const member =
    message.member ??
    (await message.guild.members.fetch(message.author.id).catch(() => null))
  if (!member) return false

  return [
    roleIds.moderator,
    roleIds.reviewer,
    roleIds.trialReviewer,
    roleIds.supportTeam,
  ].some((id) => member.roles.cache.has(id))
}

function isSupportedTicketThread(message: Message): message is Message & {
  channel: ThreadChannel
} {
  const channel = message.channel
  if (!channel.isThread()) return false

  const parentId = channel.parentId
  return (
    parentId === channelIds.modTickets ||
    parentId === channelIds.auctionsTickets
  )
}

function isValidPendingReminder(
  value: unknown
): value is TicketPendingReminder {
  if (!isObject(value)) return false

  return (
    typeof value.dueAt === 'number' &&
    Number.isFinite(value.dueAt) &&
    typeof value.messageUrl === 'string' &&
    value.messageUrl.length > 0 &&
    typeof value.responderName === 'string' &&
    value.responderName.length > 0
  )
}

function normalizeDueAt(value: number): number {
  // Backward-compat: older/manual values may be stored in seconds.
  return value < 1_000_000_000_000 ? value * 1000 : value
}

function normalizePendingReminder(
  value: unknown
): TicketPendingReminder | null {
  if (!isValidPendingReminder(value)) return null

  return {
    dueAt: normalizeDueAt(value.dueAt),
    messageUrl: value.messageUrl,
    responderName: value.responderName,
  }
}

function normalizeClaimedAt(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  return normalizeDueAt(value)
}

function normalizeStoredTicketPreference(
  pref: Record<string, unknown>
): TicketDmPreference | null {
  const openerId = pref.openerId
  const enabled = pref.enabled
  const toggleMessageUrl = pref.toggleMessageUrl
  if (typeof openerId !== 'string' || typeof enabled !== 'boolean') {
    return null
  }

  const normalizedPendingReminder = normalizePendingReminder(
    pref.pendingReminder
  )
  const normalizedDeliveryStatus = normalizeDeliveryStatus(
    pref.lastDmDeliveryStatus
  )
  const normalizedClaimedAt = normalizeClaimedAt(pref.pendingReminderClaimedAt)
  const awaitingFromFile =
    typeof pref.awaitingOpenerResponse === 'boolean'
      ? pref.awaitingOpenerResponse
      : false
  const awaitingOpenerResponse = normalizedPendingReminder
    ? true
    : awaitingFromFile

  return {
    openerId,
    enabled,
    awaitingOpenerResponse,
    ...(normalizedPendingReminder
      ? { pendingReminder: normalizedPendingReminder }
      : {}),
    ...(normalizedPendingReminder && normalizedClaimedAt !== null
      ? { pendingReminderClaimedAt: normalizedClaimedAt }
      : {}),
    ...(normalizedDeliveryStatus
      ? { lastDmDeliveryStatus: normalizedDeliveryStatus }
      : {}),
    ...(typeof toggleMessageUrl === 'string' && toggleMessageUrl.length > 0
      ? { toggleMessageUrl }
      : {}),
  }
}

function reminderMatches(
  left: TicketPendingReminder | undefined,
  right: TicketPendingReminder
): boolean {
  if (!left) return false

  return (
    left.dueAt === right.dueAt &&
    left.messageUrl === right.messageUrl &&
    left.responderName === right.responderName
  )
}

function isValidDeliveryStatus(
  value: unknown
): value is TicketDmDeliveryStatus {
  if (!isObject(value)) return false

  const state = value.state
  if (state !== 'active' && state !== 'failed') return false

  return (
    typeof value.attemptedAt === 'number' &&
    Number.isFinite(value.attemptedAt) &&
    (value.reason === undefined || typeof value.reason === 'string')
  )
}

function normalizeDeliveryStatus(
  value: unknown
): TicketDmDeliveryStatus | null {
  if (!isValidDeliveryStatus(value)) return null

  return {
    state: value.state,
    attemptedAt: normalizeDueAt(value.attemptedAt),
    ...(typeof value.reason === 'string' && value.reason.length > 0
      ? { reason: value.reason }
      : {}),
  }
}

async function writeCurrentStoreToDisk(): Promise<void> {
  const data: PersistedTicketDmPreferences = {}
  for (const [threadId, pref] of ticketDmPreferences.entries()) {
    data[threadId] = pref
  }

  const userDefaults: Record<string, boolean> = {}
  for (const [openerId, enabled] of openerDmDefaults.entries()) {
    userDefaults[openerId] = enabled
  }

  await saveMongoBackedJson<PersistedTicketDmPreferencesStore>(
    TICKET_DM_PREFS_STORE_KEY,
    {
      threads: data,
      userDefaults,
    },
    {
      operation: 'persist',
    }
  )
}

function getPersistedThreads(
  parsed: Record<string, unknown>
): PersistedTicketDmPreferences {
  if (isObject(parsed.threads)) {
    return parsed.threads as PersistedTicketDmPreferences
  }

  return parsed as PersistedTicketDmPreferences
}

function loadPersistedUserDefaults(parsed: Record<string, unknown>): boolean {
  if (!isObject(parsed.userDefaults)) {
    return false
  }

  let migrated = false
  for (const [openerId, enabled] of Object.entries(parsed.userDefaults)) {
    if (typeof enabled !== 'boolean') {
      migrated = true
      continue
    }

    openerDmDefaults.set(openerId, enabled)
  }

  return migrated
}

function getDefaultDmResponsesEnabled(openerId: string): boolean {
  return openerDmDefaults.get(openerId) ?? true
}

function isInheritedDisabled(openerId: string, enabled: boolean): boolean {
  return !enabled && !getDefaultDmResponsesEnabled(openerId)
}

function buildThreadPreference(
  openerId: string,
  enabled: boolean,
  current?: TicketDmPreference
): TicketDmPreference {
  return {
    openerId,
    enabled,
    awaitingOpenerResponse: current?.awaitingOpenerResponse ?? false,
    ...(current?.pendingReminder
      ? { pendingReminder: current.pendingReminder }
      : {}),
    ...(current?.pendingReminder &&
    typeof current.pendingReminderClaimedAt === 'number'
      ? { pendingReminderClaimedAt: current.pendingReminderClaimedAt }
      : {}),
    ...(current?.lastDmDeliveryStatus
      ? { lastDmDeliveryStatus: current.lastDmDeliveryStatus }
      : {}),
    ...(current?.toggleMessageUrl
      ? { toggleMessageUrl: current.toggleMessageUrl }
      : {}),
  }
}

async function initStore(): Promise<void> {
  if (initPromise) return initPromise

  initPromise = (async () => {
    try {
      const parsed = await loadMongoBackedJson<unknown>(
        TICKET_DM_PREFS_STORE_KEY,
        {}
      )
      if (!isObject(parsed)) return

      let migrated = !isObject(parsed.threads)

      openerDmDefaults.clear()
      if (loadPersistedUserDefaults(parsed)) {
        migrated = true
      }

      for (const [threadId, pref] of Object.entries(
        getPersistedThreads(parsed)
      )) {
        if (typeof threadId !== 'string' || !isObject(pref)) continue

        const normalizedPref = normalizeStoredTicketPreference(pref)
        if (!normalizedPref) continue

        const normalizedPendingReminder = normalizedPref.pendingReminder
        const normalizedDeliveryStatus = normalizedPref.lastDmDeliveryStatus
        const normalizedClaimedAt = normalizedPref.pendingReminderClaimedAt

        if (
          normalizedPendingReminder &&
          (!isValidPendingReminder(pref.pendingReminder) ||
            pref.awaitingOpenerResponse !== true ||
            pref.pendingReminder.dueAt !== normalizedPendingReminder.dueAt)
        ) {
          migrated = true
        }

        if (
          pref.pendingReminderClaimedAt !== undefined &&
          normalizedClaimedAt === undefined
        ) {
          migrated = true
        }

        if (
          !normalizedPendingReminder &&
          pref.pendingReminderClaimedAt !== undefined
        ) {
          migrated = true
        }

        ticketDmPreferences.set(threadId, {
          ...normalizedPref,
          ...(normalizedDeliveryStatus
            ? { lastDmDeliveryStatus: normalizedDeliveryStatus }
            : {}),
        })
      }

      if (migrated) {
        await writeCurrentStoreToDisk().catch(() => void 0)
      }
    } catch (err) {
      const maybe = err as { code?: unknown }
      if (maybe.code !== 'ENOENT') {
        console.error('Failed to load ticket DM preferences:', err)
      }
    }
  })()

  return initPromise
}

async function persistStore(): Promise<void> {
  await initStore()
  await writeCurrentStoreToDisk()
}

function queuePersist(): Promise<void> {
  writeChain = writeChain.then(() => persistStore()).catch(() => persistStore())
  return writeChain
}

function queueDm(task: () => Promise<void>): Promise<void> {
  dmQueue = dmQueue
    .then(async () => {
      await task()
      await new Promise((resolve) => setTimeout(resolve, DM_QUEUE_SPACING_MS))
    })
    .catch(async () => {
      await task()
      await new Promise((resolve) => setTimeout(resolve, DM_QUEUE_SPACING_MS))
    })

  return dmQueue
}

function queueThreadReminderTask(
  threadId: string,
  task: () => Promise<void>
): Promise<void> {
  const previous = threadReminderChains.get(threadId) ?? Promise.resolve()
  const next = previous
    .catch(() => void 0)
    .then(task)
    .finally(() => {
      if (threadReminderChains.get(threadId) === next) {
        threadReminderChains.delete(threadId)
      }
    })

  threadReminderChains.set(threadId, next)
  return next
}

function setRuntimeClient(client: Client): void {
  runtimeClient = client
  restorePendingReminderTimers()
}

function getNumericErrorCode(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value

  if (typeof value === 'string' && /^\d+$/.test(value)) {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }

  return null
}

function getDiscordErrorCode(error: unknown): number | null {
  if (!isObject(error)) return null

  const directCode = getNumericErrorCode(error.code)
  if (directCode !== null) return directCode

  if (isObject(error.rawError)) {
    const rawErrorCode = getNumericErrorCode(error.rawError.code)
    if (rawErrorCode !== null) return rawErrorCode
  }

  return null
}

function getErrorMessage(error: unknown): string {
  if (typeof error === 'string') return error
  if (error instanceof Error) return error.message

  if (isObject(error)) {
    if (typeof error.message === 'string') return error.message
    if (
      isObject(error.rawError) &&
      typeof error.rawError.message === 'string'
    ) {
      return error.rawError.message
    }
  }

  return ''
}

function summarizeDmFailureReason(error: unknown): string {
  const code = getDiscordErrorCode(error)
  const message = getErrorMessage(error).replace(/\s+/g, ' ').trim()

  if (code !== null && message) {
    return `${message} (code ${code})`.slice(0, 220)
  }
  if (message) return message.slice(0, 220)
  if (code !== null) return `Discord API error code ${code}`
  return 'Unknown error while sending the DM reminder'
}

async function summarizeDmFailureReasonForThread(
  client: Client,
  threadId: string,
  openerId: string,
  error: unknown
): Promise<string> {
  const fallback = summarizeDmFailureReason(error)
  const code = getDiscordErrorCode(error)
  const message = getErrorMessage(error)

  const looksLikeNoMutualGuildIssue =
    code === 50278 || /no mutual guilds/i.test(message)
  if (!looksLikeNoMutualGuildIssue) {
    return fallback
  }

  const channel = await client.channels.fetch(threadId).catch(() => null)
  if (!channel || !channel.isThread()) {
    return fallback
  }

  const openerMember = await channel.guild.members
    .fetch(openerId)
    .catch(() => null)
  if (!openerMember) {
    return fallback
  }

  return 'Cannot send messages to this user (likely DMs disabled for this server or bot blocked)'
}

function getMessageIdFromUrl(url: string | undefined): string | null {
  if (!url) return null

  const parts = url.split('/').filter(Boolean)
  const last = parts.at(-1)
  if (!last || !/^\d{15,22}$/.test(last)) return null
  return last
}

function describeDmDeliveryStatus(
  status: TicketDmDeliveryStatus | undefined
): string | null {
  if (!status) return null

  const lastAttempt = `last attempt: <t:${Math.floor(
    status.attemptedAt / 1000
  )}:R>`
  if (status.state === 'active') {
    return `Actively Sending DMs (${lastAttempt})`
  }

  const reason = status.reason?.trim() || 'Unknown reason'
  return `Unable to Send DMs due to ${reason} (${lastAttempt})`
}

function buildDmDeliveryStatusLine(
  status: TicketDmDeliveryStatus | undefined
): string | null {
  const description = describeDmDeliveryStatus(status)
  return description ? `DM Delivery Status: ${description}` : null
}

const DM_NOTIFICATIONS_LINE_PREFIX = '-# DM notifications: '

/** The small status line shown on dispute panels, e.g. "-# DM notifications: On". */
export function buildDmNotificationsLine(
  enabled: boolean,
  inheritedDisabled: boolean,
  status?: TicketDmDeliveryStatus
): string {
  const stateText = enabled
    ? 'On'
    : inheritedDisabled
    ? 'Off (global setting)'
    : 'Off'
  const deliveryText = describeDmDeliveryStatus(status)
  return `${DM_NOTIFICATIONS_LINE_PREFIX}${stateText}${
    deliveryText ? ` · ${deliveryText}` : ''
  }`
}

type ComponentJsonNode = {
  type: number
  content?: unknown
  custom_id?: unknown
  components?: Array<ComponentJsonNode>
}

/**
 * Updates the DM status line and toggle button inside a panel that embeds
 * them (e.g. the dispute panel) without touching the rest of its content.
 * Returns false if the panel has no DM status line to update.
 */
function patchEmbeddedDmStatus(
  nodes: Array<ComponentJsonNode>,
  pref: TicketDmPreference,
  inheritedDisabled: boolean
): boolean {
  let foundStatusLine = false

  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]
    if (!node) continue

    if (
      node.type === ComponentType.TextDisplay &&
      typeof node.content === 'string'
    ) {
      const lines = node.content.split('\n')
      const index = lines.findIndex((line) =>
        line.startsWith(DM_NOTIFICATIONS_LINE_PREFIX)
      )
      if (index !== -1) {
        lines[index] = buildDmNotificationsLine(
          pref.enabled,
          inheritedDisabled,
          pref.lastDmDeliveryStatus
        )
        node.content = lines.join('\n')
        foundStatusLine = true
      }
      continue
    }

    if (
      node.type === ComponentType.ActionRow &&
      node.components?.some(
        (child) =>
          typeof child.custom_id === 'string' &&
          child.custom_id.startsWith('dmOnResponses_')
      )
    ) {
      nodes[i] = createDmOnResponsesRow(
        pref.openerId,
        pref.enabled
      ).toJSON() as ComponentJsonNode
      continue
    }

    if (Array.isArray(node.components)) {
      foundStatusLine =
        patchEmbeddedDmStatus(node.components, pref, inheritedDisabled) ||
        foundStatusLine
    }
  }

  return foundStatusLine
}

async function updateTogglePromptEmbed(threadId: string): Promise<void> {
  const client = runtimeClient
  if (!client) return

  const pref = ticketDmPreferences.get(threadId)
  if (!pref) return

  const messageId = getMessageIdFromUrl(pref.toggleMessageUrl)
  if (!messageId) return

  const channel = await client.channels.fetch(threadId).catch(() => null)
  if (!channel || !channel.isThread()) return

  const targetMessage = await channel.messages
    .fetch(messageId)
    .catch(() => null)
  if (!targetMessage) return

  const inheritedDisabled = isInheritedDisabled(pref.openerId, pref.enabled)

  if (targetMessage.flags.has(MessageFlags.IsComponentsV2)) {
    // Panels that carry their own DM status line (dispute panels) are patched
    // in place so the rest of the panel isn't replaced.
    const existingComponents = targetMessage.components.map(
      (component) => component.toJSON() as ComponentJsonNode
    )
    if (patchEmbeddedDmStatus(existingComponents, pref, inheritedDisabled)) {
      await targetMessage
        .edit({
          components:
            existingComponents as unknown as Array<APIMessageTopLevelComponent>,
          flags: COMPONENTS_V2_FLAGS,
          allowedMentions: { parse: [] },
        })
        .catch(() => void 0)
      return
    }

    await targetMessage
      .edit({
        components: [
          createDmOnResponsesPanel(
            pref.openerId,
            pref.enabled,
            pref.lastDmDeliveryStatus,
            inheritedDisabled
          ),
        ],
        flags: COMPONENTS_V2_FLAGS,
        allowedMentions: { parse: [] },
      })
      .catch(() => void 0)
    return
  }

  await targetMessage
    .edit({
      embeds: [
        updateDmResponseEmbed(
          pref.openerId,
          pref.enabled,
          pref.lastDmDeliveryStatus,
          inheritedDisabled
        ),
      ],
      components: [createDmOnResponsesRow(pref.openerId, pref.enabled)],
      allowedMentions: { parse: [] },
    })
    .catch(() => void 0)
}

function shouldSuppressDmReminderError(error: unknown): boolean {
  const code = getDiscordErrorCode(error)
  if (code !== null && EXPECTED_DM_DELIVERY_ERROR_CODES.has(code)) {
    return true
  }

  const message = getErrorMessage(error)
  return EXPECTED_DM_DELIVERY_ERROR_PATTERNS.some((pattern) =>
    pattern.test(message)
  )
}

function buildIssueDedupeKey(options: {
  reason: string
  threadId?: string
  openerId?: string
  error?: unknown
}): string {
  const code = getDiscordErrorCode(options.error)
  const message = getErrorMessage(options.error)
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
    .slice(0, 160)

  return [
    options.reason,
    options.threadId ?? '',
    options.openerId ?? '',
    code ?? '',
    message,
  ].join('|')
}

function hasRecentlyReportedIssue(key: string): boolean {
  const now = Date.now()

  for (const [existingKey, reportedAt] of recentlyReportedDmIssues) {
    if (now - reportedAt > DM_ISSUE_DEDUPE_WINDOW_MS) {
      recentlyReportedDmIssues.delete(existingKey)
    }
  }

  const lastReportedAt = recentlyReportedDmIssues.get(key)
  if (lastReportedAt && now - lastReportedAt <= DM_ISSUE_DEDUPE_WINDOW_MS) {
    return true
  }

  recentlyReportedDmIssues.set(key, now)
  return false
}

async function reportDmReminderIssue(options: {
  reason: string
  threadId?: string
  openerId?: string
  error?: unknown
}): Promise<void> {
  if (
    options.reason === 'Failed to send DM reminder' &&
    shouldSuppressDmReminderError(options.error)
  ) {
    return
  }

  const dedupeKey = buildIssueDedupeKey(options)
  if (hasRecentlyReportedIssue(dedupeKey)) {
    return
  }

  const details: Array<string> = [`[ticket-dm] ${options.reason}`]
  if (options.threadId) details.push(`thread=${options.threadId}`)
  if (options.openerId) details.push(`opener=${options.openerId}`)

  let errorText = ''
  if (typeof options.error === 'string') {
    errorText = options.error
  } else if (options.error instanceof Error) {
    errorText = options.error.stack || options.error.message
  } else if (options.error) {
    try {
      errorText = JSON.stringify(options.error)
    } catch {
      errorText = String(options.error)
    }
  }

  if (errorText) {
    details.push(`error=${errorText.slice(0, 1200)}`)
  }

  console.error(details.join(' | '), options.error)

  const client = runtimeClient
  if (!client) return

  const channel = await client.channels
    .fetch(DM_DEBUG_CHANNEL_ID)
    .catch(() => null)
  if (!channel) return
  if (!('isTextBased' in channel) || !channel.isTextBased()) return
  const sendFn = (channel as { send?: unknown }).send
  if (typeof sendFn !== 'function') return

  await (sendFn as (options: unknown) => Promise<unknown>)
    .call(channel, {
      content: details.join('\n').slice(0, 1900),
      allowedMentions: { parse: [] },
    })
    .catch(() => void 0)
}

function clearPendingReminderTimer(threadId: string): void {
  const existing = pendingReminderTimers.get(threadId)
  if (!existing) return

  clearTimeout(existing)
  pendingReminderTimers.delete(threadId)
}

async function clearPendingReminder(threadId: string): Promise<void> {
  clearPendingReminderTimer(threadId)

  const pref = ticketDmPreferences.get(threadId)
  if (!pref?.pendingReminder) return

  const {
    pendingReminder: _removedReminder,
    pendingReminderClaimedAt: _removedClaim,
    ...nextPref
  } = pref
  ticketDmPreferences.set(threadId, {
    ...nextPref,
    awaitingOpenerResponse: false,
  })

  await queuePersist().catch(() => void 0)
}

function scheduleReminder(
  threadId: string,
  reminder: TicketPendingReminder
): void {
  if (!runtimeClient) return
  if (pendingReminderTimers.has(threadId)) return

  const pref = ticketDmPreferences.get(threadId)
  const claimDelay = pref?.pendingReminderClaimedAt
    ? pref.pendingReminderClaimedAt + PENDING_REMINDER_CLAIM_TTL_MS - Date.now()
    : 0
  const delay = Math.max(0, reminder.dueAt - Date.now(), claimDelay)
  const timer = setTimeout(() => {
    void sendPendingReminder(threadId)
  }, delay)

  pendingReminderTimers.set(threadId, timer)
}

function restorePendingReminderTimers(): void {
  if (!runtimeClient) return

  for (const [threadId, pref] of ticketDmPreferences.entries()) {
    if (!pref.pendingReminder) continue
    if (pendingReminderTimers.has(threadId)) continue

    scheduleReminder(threadId, pref.pendingReminder)
  }
}

async function claimPendingReminderForSend(
  threadId: string,
  reminder: TicketPendingReminder
): Promise<boolean> {
  const claimedAt = Date.now()
  const staleBefore = claimedAt - PENDING_REMINDER_CLAIM_TTL_MS
  const collection = (await getMongoDatabase()).collection<{
    _id: string
    updatedAt: Date
    data?: unknown
  }>(APP_DATA_COLLECTION_NAME)
  const basePath = `data.threads.${threadId}`
  const claimedAtPath = `${basePath}.pendingReminderClaimedAt`

  const result = await collection.updateOne(
    {
      _id: TICKET_DM_PREFS_STORE_KEY,
      [`${basePath}.enabled`]: true,
      [`${basePath}.pendingReminder.dueAt`]: reminder.dueAt,
      [`${basePath}.pendingReminder.messageUrl`]: reminder.messageUrl,
      [`${basePath}.pendingReminder.responderName`]: reminder.responderName,
      $or: [
        { [claimedAtPath]: { $exists: false } },
        { [claimedAtPath]: { $lte: staleBefore } },
      ],
    },
    {
      $set: {
        [claimedAtPath]: claimedAt,
        updatedAt: new Date(),
      },
    }
  )

  if (result.modifiedCount < 1) {
    return false
  }

  const current = ticketDmPreferences.get(threadId)
  if (current && reminderMatches(current.pendingReminder, reminder)) {
    ticketDmPreferences.set(threadId, {
      ...current,
      pendingReminderClaimedAt: claimedAt,
    })
  }

  return true
}

async function syncThreadPreferenceFromStore(
  threadId: string
): Promise<TicketDmPreference | undefined> {
  const parsed = await loadMongoBackedJson<unknown>(
    TICKET_DM_PREFS_STORE_KEY,
    {}
  )
  if (!isObject(parsed)) {
    clearPendingReminderTimer(threadId)
    ticketDmPreferences.delete(threadId)
    return undefined
  }

  const threads = getPersistedThreads(parsed)
  const pref = threads[threadId]
  if (!isObject(pref)) {
    clearPendingReminderTimer(threadId)
    ticketDmPreferences.delete(threadId)
    return undefined
  }

  const normalizedPref = normalizeStoredTicketPreference(pref)
  if (!normalizedPref) {
    clearPendingReminderTimer(threadId)
    ticketDmPreferences.delete(threadId)
    return undefined
  }

  ticketDmPreferences.set(threadId, normalizedPref)
  return normalizedPref
}

async function sendPendingReminder(threadId: string): Promise<void> {
  clearPendingReminderTimer(threadId)

  const client = runtimeClient
  if (!client) return

  const pref = ticketDmPreferences.get(threadId)
  const reminder = pref?.pendingReminder
  if (!pref || !pref.enabled || !reminder) return

  const claimed = await claimPendingReminderForSend(threadId, reminder).catch(
    async (error) => {
      await reportDmReminderIssue({
        reason: 'Failed to claim pending DM reminder',
        threadId,
        openerId: pref.openerId,
        error,
      })
      return false
    }
  )

  if (!claimed) {
    const latestPref = await syncThreadPreferenceFromStore(threadId).catch(
      () => pref
    )
    if (latestPref?.pendingReminder) {
      scheduleReminder(threadId, latestPref.pendingReminder)
    }
    return
  }

  const dmPanel = createTextPanel({
    accentColor: 0xff3366,
    title: 'Ticket Response',
    description: `You have a new ticket response from ${
      reminder.responderName
    }. Please check it out: [Open Ticket](${
      reminder.messageUrl
    })\n\nYou can opt out of these reminders by using the toggle in your ticket: [Click here](${
      pref.toggleMessageUrl ?? reminder.messageUrl
    })`,
  }).addTextDisplayComponents(
    new TextDisplayBuilder().setContent(
      `-# <t:${Math.floor(Date.now() / 1000)}:f>`
    )
  )

  let sendError: unknown = null
  const sent = await queueDm(async () => {
    const user = await client.users.fetch(pref.openerId).catch(() => null)
    if (!user) {
      throw new Error('Failed to fetch ticket opener user for DM reminder')
    }

    await user.send({
      components: [dmPanel],
      flags: COMPONENTS_V2_FLAGS,
      allowedMentions: { parse: [] },
    })
  })
    .then(() => true)
    .catch(async (error: unknown) => {
      sendError = error
      await reportDmReminderIssue({
        reason: 'Failed to send DM reminder',
        threadId,
        openerId: pref.openerId,
        error,
      })

      return false
    })

  const latestPref = ticketDmPreferences.get(threadId)
  if (!latestPref) return

  let deliveryStatus: TicketDmDeliveryStatus
  if (sent) {
    deliveryStatus = {
      state: 'active',
      attemptedAt: Date.now(),
    }
  } else {
    const failureReason = await summarizeDmFailureReasonForThread(
      client,
      threadId,
      pref.openerId,
      sendError
    )
    deliveryStatus = {
      state: 'failed',
      attemptedAt: Date.now(),
      reason: failureReason,
    }
  }

  if (!sent) {
    const {
      pendingReminder: _failedReminder,
      pendingReminderClaimedAt: _failedClaim,
      ...nextPref
    } = latestPref
    ticketDmPreferences.set(threadId, {
      ...nextPref,
      enabled: false,
      awaitingOpenerResponse: false,
      lastDmDeliveryStatus: deliveryStatus,
    })
    await queuePersist().catch(() => void 0)
    await updateTogglePromptEmbed(threadId)
    return
  }

  const {
    pendingReminder: _removedReminder,
    pendingReminderClaimedAt: _removedClaim,
    ...nextPref
  } = latestPref
  ticketDmPreferences.set(threadId, {
    ...nextPref,
    awaitingOpenerResponse: true,
    lastDmDeliveryStatus: deliveryStatus,
  })
  await queuePersist().catch(() => void 0)
  await updateTogglePromptEmbed(threadId)
}

function buildToggleButton(openerId: string, enabled: boolean): ButtonBuilder {
  return new ButtonBuilder()
    .setCustomId(`dmOnResponses_${openerId}`)
    .setLabel(`DM on responses: ${enabled ? 'On' : 'Off'}`)
    .setStyle(enabled ? ButtonStyle.Success : ButtonStyle.Secondary)
}

export function createDmOnResponsesRow(
  openerId: string,
  enabled = true
): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    buildToggleButton(openerId, enabled)
  )
}

export function createDmOnResponsesScopeRow(
  openerId: string,
  nextEnabled: boolean
): ActionRowBuilder<ButtonBuilder> {
  const action = nextEnabled ? 'enable' : 'disable'
  const ticketLabel = nextEnabled
    ? 'Turn On This Ticket'
    : 'Turn Off This Ticket'
  const globalLabel = nextEnabled ? 'Turn On Globally' : 'Turn Off Globally'

  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`dmOnResponsesTicket_${action}_${openerId}`)
      .setLabel(ticketLabel)
      .setStyle(nextEnabled ? ButtonStyle.Success : ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(`dmOnResponsesGlobal_${action}_${openerId}`)
      .setLabel(globalLabel)
      .setStyle(nextEnabled ? ButtonStyle.Primary : ButtonStyle.Danger)
  )
}

export async function registerTicketThread(
  threadId: string,
  openerId: string
): Promise<void> {
  await initStore()
  const existing = ticketDmPreferences.get(threadId)
  if (existing?.openerId === openerId) return

  ticketDmPreferences.set(
    threadId,
    buildThreadPreference(
      openerId,
      existing?.enabled ?? getDefaultDmResponsesEnabled(openerId),
      existing
    )
  )
  await queuePersist().catch(() => void 0)
}

export async function getTicketOpenerId(
  threadId: string
): Promise<string | null> {
  await initStore()
  return ticketDmPreferences.get(threadId)?.openerId ?? null
}

export async function getTicketDmResponsesState(
  threadId: string,
  openerId: string
): Promise<{
  enabled: boolean
  inheritedDisabled: boolean
  deliveryStatus?: TicketDmDeliveryStatus
}> {
  await initStore()

  const current = ticketDmPreferences.get(threadId)
  const resolvedOpenerId = current?.openerId ?? openerId
  const enabled =
    current?.enabled ?? getDefaultDmResponsesEnabled(resolvedOpenerId)

  return {
    enabled,
    inheritedDisabled: isInheritedDisabled(resolvedOpenerId, enabled),
    ...(current?.lastDmDeliveryStatus
      ? { deliveryStatus: current.lastDmDeliveryStatus }
      : {}),
  }
}

export async function setTicketDmResponses(
  threadId: string,
  openerId: string,
  enabled: boolean,
  scope: TicketDmResponsesScope
): Promise<boolean> {
  await initStore()

  const current = ticketDmPreferences.get(threadId)
  if (current && current.openerId !== openerId) {
    return current.enabled
  }

  const hadPendingReminder = Boolean(current?.pendingReminder)
  if (scope === 'global') {
    openerDmDefaults.set(openerId, enabled)
  }

  ticketDmPreferences.set(
    threadId,
    buildThreadPreference(openerId, enabled, current)
  )

  if (!enabled) {
    await clearPendingReminder(threadId)
  }

  if (enabled || !hadPendingReminder) {
    await queuePersist().catch(() => void 0)
  }

  await updateTogglePromptEmbed(threadId)
  return enabled
}

export async function removeTicketDmPreference(
  threadId: string
): Promise<void> {
  await initStore()
  clearPendingReminderTimer(threadId)
  ticketDmPreferences.delete(threadId)
  await queuePersist().catch(() => void 0)
}

export async function setToggleMessageUrl(
  threadId: string,
  messageUrl: string
): Promise<void> {
  await initStore()
  const current = ticketDmPreferences.get(threadId)
  if (!current) return

  ticketDmPreferences.set(threadId, {
    ...current,
    toggleMessageUrl: messageUrl,
  })
  await queuePersist().catch(() => void 0)
}

function buildDmResponsePromptDescription(
  openerId: string,
  enabled: boolean,
  status?: TicketDmDeliveryStatus,
  inheritedDisabled = false
): string {
  const statusLine = enabled
    ? `<@${openerId}> has opted in for DM responses.`
    : inheritedDisabled
    ? `<@${openerId}> opted out of ticket DMs last time.`
    : `<@${openerId}> has opted out of DM responses.`
  const deliveryStatusLine = buildDmDeliveryStatusLine(status)
  const deliveryStatusText = deliveryStatusLine
    ? `\n\n${deliveryStatusLine}`
    : ''

  return `${statusLine}\n\nWhen staff respond in this ticket, you will receive a DM reminder if you have not replied after 5 minutes.\nUse the button below to change this setting.${deliveryStatusText}`
}

export function updateDmResponseEmbed(
  openerId: string,
  enabled: boolean,
  status?: TicketDmDeliveryStatus,
  inheritedDisabled = false
): EmbedBuilder {
  return new EmbedBuilder()
    .setTitle('Ticket Response Notifications')
    .setDescription(
      buildDmResponsePromptDescription(
        openerId,
        enabled,
        status,
        inheritedDisabled
      )
    )
    .setColor(enabled ? '#2ecc71' : '#95a5a6')
}

export function createDmOnResponsesPanel(
  openerId: string,
  enabled: boolean,
  status?: TicketDmDeliveryStatus,
  inheritedDisabled = false
): ContainerBuilder {
  return createTextPanel({
    accentColor: enabled ? 0x2ecc71 : 0x95a5a6,
    title: 'Ticket Response Notifications',
    description: buildDmResponsePromptDescription(
      openerId,
      enabled,
      status,
      inheritedDisabled
    ),
  }).addActionRowComponents(createDmOnResponsesRow(openerId, enabled))
}

export function createConsolidatedDisputePanel(
  openerId: string,
  enabled: boolean,
  status: TicketDmDeliveryStatus | undefined,
  inheritedDisabled: boolean,
  botId: string,
  reviewerName: string,
  declineUrl: string,
  declineReason?: string
): ContainerBuilder {
  const dmStatusLine = enabled
    ? `<@${openerId}> has opted in for DM responses.`
    : inheritedDisabled
    ? `<@${openerId}> opted out of ticket DMs.`
    : `<@${openerId}> has opted out of DM responses.`

  const deliveryStatusLine = buildDmDeliveryStatusLine(status)
  const deliveryStatusText = deliveryStatusLine
    ? `\n\n${deliveryStatusLine}`
    : ''

  const declineDetailsLines = [
    `Reviewer: ${reviewerName}`,
    ...(declineReason ? [`Reason: ${declineReason}`] : []),
    `[See original decline](${declineUrl})`,
  ]

  return createTextPanel({
    accentColor: 0xff3366,
    title: 'Dispute Summary',
    description: [
      '**Bot Information**',
      `Bot ID: \`${botId}\``,
      '',
      '**Decline Details**',
      ...declineDetailsLines,
      '',
      '**Ticket Response Notifications**',
      dmStatusLine,
      '',
      'When staff respond in this ticket, you will receive a DM reminder if you have not replied after 5 minutes.',
      ...(deliveryStatusText ? [deliveryStatusText] : []),
    ].join('\n'),
  }).addActionRowComponents(createDmOnResponsesRow(openerId, enabled))
}

export function getTicketDmDeliveryStatus(
  threadId: string
): TicketDmDeliveryStatus | undefined {
  return ticketDmPreferences.get(threadId)?.lastDmDeliveryStatus
}

export async function sendDmOnResponsesPrompt(
  thread: ThreadChannel,
  openerId: string
): Promise<void> {
  setRuntimeClient(thread.client)
  await registerTicketThread(thread.id, openerId)

  const current = ticketDmPreferences.get(thread.id)
  const enabled = current?.enabled ?? getDefaultDmResponsesEnabled(openerId)
  const inheritedDisabled = isInheritedDisabled(openerId, enabled)

  const sent = await thread.send({
    components: [
      createDmOnResponsesPanel(openerId, enabled, undefined, inheritedDisabled),
    ],
    flags: COMPONENTS_V2_FLAGS,
    allowedMentions: { parse: [] },
  })

  ticketDmPreferences.set(thread.id, {
    ...buildThreadPreference(openerId, enabled, current),
    toggleMessageUrl: sent.url,
  })
  await queuePersist().catch(() => void 0)
}

export async function maybeNotifyTicketResponse(
  message: Message
): Promise<void> {
  try {
    setRuntimeClient(message.client)

    if (!message.inGuild()) return
    if (message.author.bot || message.webhookId || message.system) return
    if (!isSupportedTicketThread(message)) return

    await queueThreadReminderTask(message.channel.id, async () => {
      await initStore()
      const pref = ticketDmPreferences.get(message.channel.id)
      if (!pref || !pref.enabled) return

      // The opener replied in-thread, so cancel any pending reminder
      // and allow the next staff cycle to notify again.
      if (message.author.id === pref.openerId) {
        await clearPendingReminder(message.channel.id)

        const latestPref = ticketDmPreferences.get(message.channel.id)
        if (latestPref?.awaitingOpenerResponse) {
          ticketDmPreferences.set(message.channel.id, {
            ...latestPref,
            awaitingOpenerResponse: false,
          })
          await queuePersist().catch(() => void 0)
        }

        return
      }

      if (!(await isStaffMessage(message))) return

      const latestPref = ticketDmPreferences.get(message.channel.id)
      if (!latestPref || !latestPref.enabled) return

      // Notify once per staff cycle.
      if (latestPref.awaitingOpenerResponse) return
      if (latestPref.pendingReminder) return

      const dueAt = Date.now() + STAFF_RESPONSE_REMINDER_DELAY_MS
      const pendingReminder: TicketPendingReminder = {
        dueAt,
        messageUrl: message.url,
        responderName: message.member?.displayName ?? message.author.username,
      }

      const { pendingReminderClaimedAt: _previousClaimedAt, ...restPref } =
        latestPref

      ticketDmPreferences.set(message.channel.id, {
        ...restPref,
        awaitingOpenerResponse: true,
        pendingReminder,
      })
      await queuePersist().catch(() => void 0)

      scheduleReminder(message.channel.id, pendingReminder)
    })
  } catch (error) {
    await reportDmReminderIssue({
      reason: 'Error in ticket DM reminder workflow',
      threadId: message.channel.id,
      error,
    })
  }
}

export async function initializeTicketDmStore(client: Client): Promise<void> {
  setRuntimeClient(client)
  await initStore()
}
