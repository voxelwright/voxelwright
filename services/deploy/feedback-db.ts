// The feedback D1 databases, one owner for their ids and names: cloudflare.config.ts binds them, migrate.ts migrates them.
export const PROD_FEEDBACK_DB = { id: '3b394a2f-5733-4822-bc01-3be5bfc7e57d', name: 'voxelwright-feedback' }
// Dev's own database, so test reports never mix with players'. Kept here, not in a repository variable: while the id
// lived only there and nobody set it, every report filed on dev.voxels.world got 503 (#1187).
export const DEV_FEEDBACK_DB = { id: '1bba7889-2686-4abb-9984-ef29579554da', name: 'voxelwright-feedback-dev' }

/** The database a target deploys against. An unset repository variable reaches the deploy as an empty string. */
export function feedbackDbFor(target: string, env = process.env) {
  if (target === 'dev') {
    return {
      id: (env.DEV_FEEDBACK_DB_ID || '').trim() || DEV_FEEDBACK_DB.id,
      name: (env.DEV_FEEDBACK_DB_NAME || '').trim() || DEV_FEEDBACK_DB.name,
    }
  }
  if (target === 'production' || target === 'prod') return { ...PROD_FEEDBACK_DB }
  throw Error(`Unknown deploy target '${target}' (expected 'dev' or 'production').`)
}
