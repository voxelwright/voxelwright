// What a friend's link opens first (#2386): the card, and nothing else of the game. The built page asks for this ahead
// of client.ts where its address is a link (sf/bundle.mjs), so a phone has the card up while the rest is on its way.
import '../../../../engine/page/lobbies.ts'
import { startJoin } from './main/start-join.ts'

startJoin(null)
