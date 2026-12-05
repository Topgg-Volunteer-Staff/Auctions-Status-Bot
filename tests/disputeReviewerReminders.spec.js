/* eslint-disable @typescript-eslint/no-var-requires */
require('./jasmine/reporter')

const { Collection } = require('discord.js')
const {
  buildDisputeReviewerReminderMessage,
  getDueDisputeReminderInterval,
  hasUserPostedInThread,
} = require('../dist/utils/tickets/disputeReviewerReminders')

const DAY_MS = 24 * 60 * 60 * 1000
const OPENED_AT = Date.UTC(2026, 0, 1)
const REVIEWER_ID = '123456789012345678'

function createThread(pages) {
  const calls = []
  return {
    calls,
    messages: {
      fetch: async (options) => {
        calls.push(options)
        const page = pages[calls.length - 1] ?? []
        return new Collection(page.map((message) => [message.id, message]))
      },
    },
  }
}

function message(id, authorId, system = false) {
  return { id, author: { id: authorId }, system }
}

describe('dispute reviewer reminders', () => {
  it('is not due before the first 24 hours have passed', () => {
    expect(getDueDisputeReminderInterval(OPENED_AT, OPENED_AT, 0)).toBeNull()
    expect(
      getDueDisputeReminderInterval(OPENED_AT + DAY_MS - 1, OPENED_AT, 0)
    ).toBeNull()
  })

  it('is due once per 24-hour interval', () => {
    expect(
      getDueDisputeReminderInterval(OPENED_AT + DAY_MS, OPENED_AT, 0)
    ).toBe(1)
    expect(
      getDueDisputeReminderInterval(OPENED_AT + 2 * DAY_MS - 1, OPENED_AT, 1)
    ).toBeNull()
    expect(
      getDueDisputeReminderInterval(OPENED_AT + 2 * DAY_MS, OPENED_AT, 1)
    ).toBe(2)
  })

  it('sends a single catch-up reminder after missed intervals', () => {
    expect(
      getDueDisputeReminderInterval(OPENED_AT + 5 * DAY_MS + 1, OPENED_AT, 1)
    ).toBe(5)
  })

  it('pings only the reviewer and links to the dispute', () => {
    const payload = buildDisputeReviewerReminderMessage(
      { id: '999999999999999999', url: 'https://discord.com/channels/1/2' },
      REVIEWER_ID,
      OPENED_AT
    )
    const panel = payload.components[0].toJSON()
    const section = panel.components[0]

    expect(payload.allowedMentions).toEqual({
      users: [REVIEWER_ID],
      roles: [],
      parse: [],
    })
    expect(section.components[0].content).toContain(`<@${REVIEWER_ID}>`)
    expect(section.components[0].content).toContain('<#999999999999999999>')
    expect(section.components[0].content).toContain(
      `<t:${Math.floor(OPENED_AT / 1000)}:R>`
    )
    expect(section.accessory.url).toBe('https://discord.com/channels/1/2')
  })

  it('detects a reviewer message on a later page', async () => {
    const firstPage = Array.from({ length: 100 }, (_, index) =>
      message(String(1000 - index), '1')
    )
    const thread = createThread([firstPage, [message('5', REVIEWER_ID)]])

    expect(await hasUserPostedInThread(thread, REVIEWER_ID)).toBeTrue()
    expect(thread.calls[1].before).toBe('901')
  })

  it('ignores system messages and other authors', async () => {
    const thread = createThread([
      [message('3', '1'), message('2', REVIEWER_ID, true), message('1', '2')],
    ])

    expect(await hasUserPostedInThread(thread, REVIEWER_ID)).toBeFalse()
    expect(thread.calls.length).toBe(1)
  })
})
