import type { Client } from 'discord.js'

const TOPGG_GRAPHQL_URL = 'https://api.top.gg/graphql'
const TOPGG_REQUEST_TIMEOUT_MS = 10_000
const TOPGG_CACHE_TTL_MS = 60_000

interface GraphQLResponse<T> {
  data?: T
  errors?: Array<{
    message: string
    path?: Array<string | number>
  }>
}

export interface TopggEntity {
  id: string
  name: string
  platform: string
  type: string
}

export interface TopggUserTeam {
  members: Array<{
    userId: string
    role: string
  }>
  entities: Array<TopggEntity>
}

export interface TopggBotTeam {
  members: Array<{
    user: {
      id: string
      username: string
    }
    role: string
  }>
}

export interface TopggBotModPanelInfo {
  internalId: string
  reviewStatus: string | null
  iconUrl: string | null
}

export type TopggLookupErrorKind =
  | 'http'
  | 'graphql'
  | 'cloudflare'
  | 'invalid-response'
  | 'network'
  | 'timeout'

export class TopggLookupError extends Error {
  public readonly kind: TopggLookupErrorKind

  public constructor(kind: TopggLookupErrorKind, message: string) {
    super(message)
    this.name = 'TopggLookupError'
    this.kind = kind
  }
}

type CacheEntry<T> = {
  expiresAt: number
  value: T
}

const userTeamCache = new Map<string, CacheEntry<Array<TopggUserTeam>>>()
const botOwnershipCache = new Map<
  string,
  CacheEntry<{
    owners: Array<string>
    team: TopggBotTeam | null
  }>
>()
const entityModPanelInfoCache = new Map<
  string,
  CacheEntry<TopggBotModPanelInfo>
>()

const USER_TEAMS_QUERY = `
  query UserTeams($id: String!) {
    user(id: $id) {
      teams {
        members {
          userId
          role
        }
        entities {
          id
          name
          platform
          type
        }
      }
    }
  }
`

const BOT_TEAM_QUERY = `
  query BotTeam($id: String!) {
    entityExternal(externalId: $id, type: BOT, platform: DISCORD) {
      ownerIds
      team {
        members {
          user {
            id
            username
          }
          role
        }
      }
    }
  }
`

const ENTITY_MOD_PANEL_INFO_QUERY = `
  query EntityModPanelInfo($id: String!, $platform: Platform!, $type: EntityType!) {
    entityExternal(externalId: $id, platform: $platform, type: $type) {
      internalId: id
      reviewStatus
      iconUrl
    }
  }
`

const isCloudflareChallenge = (body: string): boolean => {
  const normalizedBody = body.toLowerCase()
  return (
    normalizedBody.includes('just a moment') ||
    normalizedBody.includes('cf-chl') ||
    normalizedBody.includes('challenge-platform')
  )
}

const getCached = <T>(
  cache: Map<string, CacheEntry<T>>,
  id: string
): T | null => {
  const cached = cache.get(id)
  if (!cached) return null

  if (cached.expiresAt <= Date.now()) {
    cache.delete(id)
    return null
  }

  return cached.value
}

const setCached = <T>(
  cache: Map<string, CacheEntry<T>>,
  id: string,
  value: T
): void => {
  cache.set(id, {
    expiresAt: Date.now() + TOPGG_CACHE_TTL_MS,
    value,
  })
}

export function validateDiscordId(input: string): string {
  const normalizedId = input.trim().replace(/^<@!?(\d+)>$/, '$1')

  if (!/^\d{17,20}$/.test(normalizedId)) {
    throw new Error('The supplied value is not a valid Discord user or bot ID')
  }

  return normalizedId
}

export function getTopggBotUrl(discordBotId: string): string {
  return `https://top.gg/bot/${validateDiscordId(discordBotId)}`
}

export function getTopggTeamUrl(teamId: string): string {
  const normalizedId = teamId.trim()
  if (!normalizedId) throw new Error('The supplied Top.gg team ID is empty')

  return `https://top.gg/team/${encodeURIComponent(normalizedId)}`
}

export function getTopggModPanelUrl(internalId: string): string {
  const normalizedId = internalId.trim()
  if (!normalizedId) throw new Error('The supplied Top.gg internal ID is empty')

  return `https://moderation.top.gg/project/${encodeURIComponent(normalizedId)}`
}

export async function topggGraphql<T>(
  query: string,
  variables: Record<string, unknown>
): Promise<T> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'User-Agent': 'Top-GG-Tickets/1.0 (+https://top.gg)',
  }

  const graphqlToken = process.env.GRAPHQL_API_TOKEN?.trim()
  if (graphqlToken) {
    headers.Authorization = `Bearer ${graphqlToken}`
  }

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), TOPGG_REQUEST_TIMEOUT_MS)

  let response: Response
  try {
    response = await fetch(TOPGG_GRAPHQL_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify({ query, variables }),
      signal: controller.signal,
    })
  } catch (error) {
    if (controller.signal.aborted) {
      throw new TopggLookupError('timeout', 'Top.gg GraphQL request timed out')
    }

    throw new TopggLookupError(
      'network',
      `Top.gg GraphQL request failed: ${
        error instanceof Error ? error.message : String(error)
      }`
    )
  } finally {
    clearTimeout(timeout)
  }

  const contentType = response.headers.get('content-type') ?? ''
  const responseText = await response.text().catch(() => '')

  if (isCloudflareChallenge(responseText)) {
    throw new TopggLookupError(
      'cloudflare',
      'Top.gg returned a Cloudflare challenge instead of GraphQL JSON'
    )
  }

  if (!response.ok) {
    throw new TopggLookupError(
      'http',
      `Top.gg GraphQL returned HTTP ${response.status}${
        responseText ? `: ${responseText.slice(0, 300)}` : ''
      }`
    )
  }

  if (!contentType.toLowerCase().includes('application/json')) {
    throw new TopggLookupError(
      'invalid-response',
      `Top.gg returned an unexpected content type: ${contentType || 'unknown'}`
    )
  }

  let result: GraphQLResponse<T>
  try {
    result = JSON.parse(responseText) as GraphQLResponse<T>
  } catch {
    throw new TopggLookupError(
      'invalid-response',
      'Top.gg returned invalid GraphQL JSON'
    )
  }

  if (result.errors?.length) {
    throw new TopggLookupError(
      'graphql',
      `Top.gg GraphQL error: ${result.errors
        .map((error) => error.message)
        .join('; ')}`
    )
  }

  if (!result.data) {
    throw new TopggLookupError(
      'invalid-response',
      'Top.gg GraphQL returned no data'
    )
  }

  return result.data
}

export async function fetchTopggUserTeams(
  discordUserId: string
): Promise<Array<TopggUserTeam>> {
  const id = validateDiscordId(discordUserId)
  const cached = getCached(userTeamCache, id)
  if (cached) return cached

  const data = await topggGraphql<{
    user: {
      teams?: Array<TopggUserTeam>
    } | null
  }>(USER_TEAMS_QUERY, { id })

  const teams = data.user?.teams ?? []
  setCached(userTeamCache, id, teams)
  return teams
}

export async function isTopggUserOnBotTeam(
  discordUserId: string,
  discordBotId: string,
  botTeam: TopggBotTeam | null = null
): Promise<boolean> {
  const botId = validateDiscordId(discordBotId)
  const teams = await fetchTopggUserTeams(discordUserId)

  const teamContainsDiscordBot = teams.some((team) =>
    team.entities.some(
      (entity) =>
        entity.id === botId &&
        entity.platform.toUpperCase() === 'DISCORD' &&
        entity.type.toUpperCase() === 'BOT'
    )
  )
  if (teamContainsDiscordBot) return true

  const botTeamMemberIds = new Set(
    botTeam?.members.map((member) => member.user.id) ?? []
  )
  if (botTeamMemberIds.size === 0) return false

  return teams.some((team) => {
    const userTeamMemberIds = new Set(
      team.members.map((member) => member.userId)
    )

    return (
      userTeamMemberIds.size === botTeamMemberIds.size &&
      Array.from(botTeamMemberIds).every((id) => userTeamMemberIds.has(id))
    )
  })
}

export async function fetchTopggBotOwnership(discordBotId: string): Promise<{
  owners: Array<string>
  team: TopggBotTeam | null
}> {
  const id = validateDiscordId(discordBotId)
  const cached = getCached(botOwnershipCache, id)
  if (cached) return cached

  const data = await topggGraphql<{
    entityExternal: {
      ownerIds?: Array<string>
      team?: TopggBotTeam | null
    } | null
  }>(BOT_TEAM_QUERY, { id })

  const ownership = {
    owners: data.entityExternal?.ownerIds ?? [],
    team: data.entityExternal?.team ?? null,
  }
  setCached(botOwnershipCache, id, ownership)
  return ownership
}

export async function fetchTopggEntityModPanelInfo(
  discordId: string,
  type: 'BOT' | 'SERVER'
): Promise<TopggBotModPanelInfo | null> {
  const id = validateDiscordId(discordId)
  const cacheKey = `${type}:${id}`
  const cached = getCached(entityModPanelInfoCache, cacheKey)
  if (cached) return cached

  const data = await topggGraphql<{
    entityExternal: {
      internalId?: string
      reviewStatus?: string | null
      iconUrl?: string | null
    } | null
  }>(ENTITY_MOD_PANEL_INFO_QUERY, { id, platform: 'DISCORD', type })

  if (!data.entityExternal?.internalId) return null

  const info: TopggBotModPanelInfo = {
    internalId: data.entityExternal.internalId,
    reviewStatus: data.entityExternal.reviewStatus ?? null,
    iconUrl: data.entityExternal.iconUrl ?? null,
  }
  setCached(entityModPanelInfoCache, cacheKey, info)
  return info
}

export async function fetchTopggBotModPanelInfo(
  discordBotId: string
): Promise<TopggBotModPanelInfo | null> {
  return fetchTopggEntityModPanelInfo(discordBotId, 'BOT')
}

export async function fetchTopggServerModPanelInfo(
  discordServerId: string
): Promise<TopggBotModPanelInfo | null> {
  return fetchTopggEntityModPanelInfo(discordServerId, 'SERVER')
}

export async function fetchTopggTeamsForDiscordId(
  client: Client,
  input: string
): Promise<
  | {
      type: 'user'
      id: string
      username: string
      teams: Array<TopggUserTeam>
    }
  | {
      type: 'bot'
      id: string
      username: string
      owners: Array<string>
      team: TopggBotTeam | null
    }
> {
  const id = validateDiscordId(input)
  const discordUser = await client.users.fetch(id, { force: true })

  if (discordUser.bot) {
    const ownership = await fetchTopggBotOwnership(id)
    return {
      type: 'bot',
      id,
      username: discordUser.username,
      owners: ownership.owners,
      team: ownership.team,
    }
  }

  return {
    type: 'user',
    id,
    username: discordUser.username,
    teams: await fetchTopggUserTeams(id),
  }
}

export function clearTopggTeamCache(): void {
  userTeamCache.clear()
  botOwnershipCache.clear()
  entityModPanelInfoCache.clear()
}
