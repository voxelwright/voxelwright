// Browser entry. The page requests gameplay only once the first view is ready.
import { startGame } from '../../../engine/page/main.ts'

startGame(() => import('./gameplay.ts'))
