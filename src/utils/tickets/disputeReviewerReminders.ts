import {
  ButtonBuilder,
  ButtonStyle,
  Client,
  ContainerBuilder,
  DiscordAPIError,
  GuildMember,
  MessageCreateOptions,
  RESTJSONErrorCodes,
  SectionBuilder,
  TextChannel,
  TextDisplayBuilder,
  ThreadChannel,
} from 'discord.js'

import { channelIds, resolvedFlag, roleIds } from '../../globals'
import { COMPONENTS_V2_FLAGS } from '../componentsV2'
import {
  loadMongoBackedJson,
  saveMongoBackedJson,
} from '../db/mongoBackedJsonStore'

// When a dispute is opened against a reviewer the bot could identify, that
// reviewer is pinged in the reviewers chat every 24 hours until they post in
// the dispute thread (or the ticket is closed).

export const DISPUTE_REVIEWER_REMINDER_INTERVAL = 24 * 60 * 60 * 1000

const STORE_KEY = 'dispute-reviewer-reminders'
const MESSAGE_SCAN_PAGE_SIZE = 100
const MAX_MESSAGE_SCAN_PAGES = 10
const REMINDER_COLOR = 0xff3366

type DisputeReviewerReminder = {
  reviewerId: string
  openedAt: number
  // Number of 24-hour intervals already reminded for, counted from openedAt.
  remindedIntervals: number
}

const reminders = new Map<string, DisputeReviewerReminder>()

let initPromise: Promise<void> | null = null
let writeChain: Promise<void> = Promise.resolve()
let checkInProgress = false

function isSnowflake(value: unknown): value is string {
  return typeof value === 'string' && /^\d{10,30}$/.test(value)
}

function normalizeReminder(value: unknown): DisputeReviewerReminder | null {
  if (!value || typeof value !== 'object') return null

  const entry = value as Record<string, unknown>
  if (
    !isSnowflake(entry.reviewerId) ||
    typeof entry.openedAt !== 'number' ||
    !Number.isFinite(entry.openedAt) ||
    typeof entry.remindedIntervals !== 'number' ||
    !Number.isInteger(entry.remindedIntervals) ||
    entry.remindedIntervals < 0
  ) {
    return null
  }

  return {
    reviewerId: entry.reviewerId,
    openedAt: entry.openedAt,
    remindedIntervals: entry.remindedIntervals,
  }
}

function initStore(): Promise<void> {
  if (initPromise) return initPromise

  initPromise = (async () => {
    // Throw on read failure so a Mongo outage can't make us persist an empty
    // map over the real one.
    const parsed = await loadMongoBackedJson<unknown>(
      STORE_KEY,
      {},
      { throwOnError: true }
    )

    reminders.clear()
    if (!parsed || typeof parsed !== 'object') return

    for (const [threadId, value] of Object.entries(
      parsed as Record<string, unknown>
    )) {
      if (!isSnowflake(threadId)) continue
      const reminder = normalizeReminder(value)
      if (reminder) reminders.set(threadId, reminder)
    }
  })().catch((error) => {
    initPromise = null
    throw error
  })

  return initPromise
}

function queuePersist(): Promise<void> {
  const persist = () =>
    saveMongoBackedJson(STORE_KEY, Object.fromEntries(reminders), {
      operation: 'persist',
    })

  writeChain = writeChain.then(persist).catch(persist)
  return writeChain
}

export async function registerDisputeReviewerReminder(
  threadId: string,
  reviewerId: string,
  openedAt = Date.now()
): Promise<void> {
  if (!isSnowflake(threadId) || !isSnowflake(reviewerId)) return

  await initStore()
  reminders.set(threadId, { reviewerId, openedAt, remindedIntervals: 0 })
  await queuePersist()
}

async function removeReminder(threadId: string): Promise<void> {
  if (!reminders.delete(threadId)) return
  await queuePersist().catch(() => void 0)
}

// Returns the 24-hour interval a reminder is due for, or null if the reviewer
// was already reminded for the current interval. If the bot was offline for
// several intervals, only one reminder is sent for the latest one.
export function getDueDisputeReminderInterval(
  now: number,
  openedAt: number,
  remindedIntervals: number
): number | null {
  const elapsedIntervals = Math.floor(
    (now - openedAt) / DISPUTE_REVIEWER_REMINDER_INTERVAL
  )
  return elapsedIntervals >= 1 && elapsedIntervals > remindedIntervals
    ? elapsedIntervals
    : null
}

export function buildDisputeReviewerReminderMessage(
  thread: Pick<ThreadChannel, 'id' | 'url'>,
  reviewerId: string,
  openedAt: number
): MessageCreateOptions {
  const content = `<@${reviewerId}> -> Please check <#${
    thread.id
  }>. This dispute was opened <t:${Math.floor(
    openedAt / 1000
  )}:R> and you haven't replied in it yet.`

  const panel = new ContainerBuilder()
    .setAccentColor(REMINDER_COLOR)
    .addSectionComponents(
      new SectionBuilder()
        .addTextDisplayComponents(new TextDisplayBuilder().setContent(content))
        .setButtonAccessory(
          new ButtonBuilder()
            .setLabel('Go to ticket')
            .setStyle(ButtonStyle.Link)
            .setURL(thread.url)
        )
    )

  return {
    components: [panel],
    flags: COMPONENTS_V2_FLAGS,
    allowedMentions: { users: [reviewerId], roles: [], parse: [] },
  }
}

export async function hasUserPostedInThread(
  thread: Pick<ThreadChannel, 'messages'>,
  userId: string
): Promise<boolean> {
  let before: string | undefined

  for (let page = 0; page < MAX_MESSAGE_SCAN_PAGES; page++) {
    const messages = await thread.messages.fetch({
      limit: MESSAGE_SCAN_PAGE_SIZE,
      ...(before ? { before } : {}),
    })

    for (const message of messages.values()) {
      if (message.author.id === userId && !message.system) return true
    }

    before = messages.last()?.id
    if (!before || messages.size < MESSAGE_SCAN_PAGE_SIZE) break
  }

  return false
}

function isDiscordErrorCode(error: unknown, code: number): boolean {
  return error instanceof DiscordAPIError && error.code === code
}

export async function checkDisputeReviewerReminders(
  client: Client
): Promise<void> {
  if (checkInProgress) return
  checkInProgress = true

  try {
    await initStore()

    const now = Date.now()
    const dueReminders = Array.from(reminders.entries()).filter(
      ([, reminder]) =>
        getDueDisputeReminderInterval(
          now,
          reminder.openedAt,
          reminder.remindedIntervals
        ) !== null
    )
    if (dueReminders.length === 0) return

    const alertChannel = (await client.channels
      .fetch(channelIds.inactiveThreadAlertsReviewers)
      .catch(() => null)) as TextChannel | null
    if (!alertChannel) {
      console.warn(
        `Reviewers chat ${channelIds.inactiveThreadAlertsReviewers} not found; skipping dispute reviewer reminders`
      )
      return
    }

    for (const [threadId, reminder] of dueReminders) {
      try {
        await processReminder(alertChannel, threadId, reminder, now)
      } catch (error) {
        console.error(
          `Failed to process dispute reviewer reminder for ${threadId}:`,
          error
        )
      }
    }
  } catch (error) {
    console.error('Error in checkDisputeReviewerReminders:', error)
  } finally {
    checkInProgress = false
  }
}

async function processReminder(
  alertChannel: TextChannel,
  threadId: string,
  reminder: DisputeReviewerReminder,
  now: number
): Promise<void> {
  let thread: ThreadChannel | null
  try {
    thread = (await alertChannel.client.channels.fetch(
      threadId
    )) as ThreadChannel | null
  } catch (error) {
    if (isDiscordErrorCode(error, RESTJSONErrorCodes.UnknownChannel)) {
      await removeReminder(threadId)
    }
    return
  }

  if (
    !thread ||
    thread.parentId !== channelIds.modTickets ||
    thread.locked ||
    thread.name.startsWith(resolvedFlag)
  ) {
    await removeReminder(threadId)
    return
  }

  let reviewer: GuildMember
  try {
    reviewer = await thread.guild.members.fetch(reminder.reviewerId)
  } catch (error) {
    if (isDiscordErrorCode(error, RESTJSONErrorCodes.UnknownMember)) {
      await removeReminder(threadId)
    }
    return
  }

  if (
    !reviewer.roles.cache.has(roleIds.reviewer) &&
    !reviewer.roles.cache.has(roleIds.trialReviewer)
  ) {
    await removeReminder(threadId)
    return
  }

  if (await hasUserPostedInThread(thread, reminder.reviewerId)) {
    await removeReminder(threadId)
    return
  }

  const dueInterval = getDueDisputeReminderInterval(
    now,
    reminder.openedAt,
    reminder.remindedIntervals
  )
  if (dueInterval === null) return

  await alertChannel.send(
    buildDisputeReviewerReminderMessage(
      thread,
      reminder.reviewerId,
      reminder.openedAt
    )
  )

  // The entry may have been replaced while we were awaiting Discord.
  if (reminders.get(threadId) === reminder) {
    reminder.remindedIntervals = dueInterval
    await queuePersist().catch(() => void 0)
  }
}
