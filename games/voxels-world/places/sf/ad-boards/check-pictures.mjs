#!/usr/bin/env node
// Checks the private folder of the billboards' real pictures (#2475) before it is packed for a build:
//   node games/voxels-world/places/sf/ad-boards/check-pictures.mjs [media folder]
// Every ad has a picture, every picture has an ad, and none would be stretched by its board.
import { homedir } from 'node:os'
import { join } from 'node:path'
import { adPictures } from '../../../../../engine/sf/ad-pictures.mjs'
import { ADS } from './ads.ts'
import { hangable } from './pictures.ts'

const media = process.argv[2] ?? join(homedir(), '.village/engine/sf/eggs/media')
const { real, refused } = hangable(adPictures(media).index), without = ADS.filter((a) => !(a.id in real)).map((a) => `${a.id}: no picture`)
for (const line of [...refused, ...without]) console.error(line)
console.log(`${Object.keys(real).length} of ${ADS.length} billboard ads have their real picture in ${media}`)
process.exit(refused.length || without.length ? 1 : 0)
