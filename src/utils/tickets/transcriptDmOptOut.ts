import { getMongoDatabase } from '../db/mongo'

// Lives in appData next to the other stores, but each user's entry is
// toggled on its own with $set/$unset so two people changing their setting
// at the same time can't overwrite each other.
const STORE_KEY = 'transcript-dm-opt-outs'
const COLLECTION_NAME = 'appData'

type OptOutDocument = {
  _id: string
  // userId -> when they opted out (ms)
  data?: Record<string, number>
  updatedAt: Date
}

const getCollection = async () =>
  (await getMongoDatabase()).collection<OptOutDocument>(COLLECTION_NAME)

export const setTranscriptDmOptOut = async (
  userId: string,
  optedOut: boolean
): Promise<void> => {
  const collection = await getCollection()
  const field = `data.${userId}`

  await collection.updateOne(
    { _id: STORE_KEY },
    optedOut
      ? { $set: { [field]: Date.now(), updatedAt: new Date() } }
      : { $unset: { [field]: '' }, $set: { updatedAt: new Date() } },
    { upsert: true }
  )
}

/** Returns which of `userIds` have opted out of transcript DMs. */
export const getTranscriptDmOptOuts = async (
  userIds: Array<string>
): Promise<Set<string>> => {
  if (userIds.length === 0) return new Set()

  const collection = await getCollection()
  const doc = await collection.findOne({ _id: STORE_KEY })
  const data = doc?.data ?? {}

  return new Set(userIds.filter((id) => typeof data[id] === 'number'))
}
