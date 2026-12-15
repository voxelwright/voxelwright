import { readFileSync, readdirSync } from 'node:fs'
import { parseCharacterPack } from '../../../engine/page/character-format.ts'
import { SF_PLAYER_SKIN, SF_SPECIALIST_SKINS } from '../../../engine/page/sf-resident-roster.ts'

export const file = path => new Uint8Array(readFileSync(new URL('../../../engine/' + path, import.meta.url))).buffer
export const roster = readdirSync(new URL('../../../engine/sf/characters/', import.meta.url)).filter(f => f.endsWith('.chr')).sort()
  .map(f => parseCharacterPack(file('sf/characters/' + f)))
export const donors = [SF_PLAYER_SKIN, SF_SPECIALIST_SKINS.courier, 'resident-01-tech-founder'].map(name => roster.find(a => a.name === name))
export const player = donors[0]
