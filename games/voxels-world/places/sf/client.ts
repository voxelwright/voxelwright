// Browser entry. The page requests gameplay only once the first view is ready.
import { startGame } from './main.ts'

startGame(() => import('./gameplay.ts'))
