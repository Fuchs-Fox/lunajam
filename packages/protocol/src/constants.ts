export const PROTOCOL_VERSION = 3 as const

export const DEFAULT_HUB_URL = 'https://jam.sn0w13.de'
export const LEGACY_LUNAJAM_URL = 'https://lunajam.sn0w13.de'

export const ROOM_CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'
export const ROOM_CODE_LENGTH = 8

export const MAX_QUEUE_TRACKS = 500
export const MAX_BATCH_ADD = 100
export const MAX_PARTICIPANTS = 64
export const MAX_MESSAGE_CHARS = 4 * 1024 * 1024

export const COVER_DOMAINS = [
  'resources.tidal.com',
  'tidal.com',
  'scdn.co',
  'spotifycdn.com',
  'sndcdn.com',
  'ytimg.com',
  'ggpht.com',
  'googleusercontent.com',
  'mzstatic.com',
  'dzcdn.net',
  'bcbits.com',
  'coverartarchive.org',
  'archive.org',
  'discordapp.com',
  'discordapp.net',
  'githubusercontent.com',
  'imgur.com',
  'catbox.moe',
] as const

export const PREVIEW_AUDIO_DOMAINS = [
  'dzcdn.net',
  'itunes.apple.com',
  'mzstatic.com',
  'scdn.co',
  'sndcdn.com',
  'jam.sn0w13.de',
] as const

export const TRUSTED_LOOPBACK_PORTS = [
  24860,
  24861,
  24862,
  24863,
  24864,
  24865,
  24866,
  24867,
  24868,
  24869,
] as const
