import type { HuskVariant } from './husk-car.ts'

const VALID_MODEL_NAME = /^[a-z0-9_-]{1,80}$/i
export const isValidName = (name: string) => VALID_MODEL_NAME.test(name) && name !== '0' && name !== 'false'

/** Try an unregistered Factory car in one real street/garage slot. Only
 * loopback builds can read these files. A missing variant must fail visibly
 * instead of falling through to the release car with the same model ID. */
export function huskCandidate(href: string) {
  const { protocol, hostname, searchParams: q } = new URL(href)
  if (!['http:', 'https:'].includes(protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(hostname) ||
      q.get('stage') === 'workbench') return null
  const name = q.get('husk') ?? '', id = q.get('huskAs') ?? name
  if (!isValidName(name) || !isValidName(id)) return null
  const explicit = q.get('huskCars') ?? q.get('huskCar')
  if (explicit === '0' || explicit === 'false') return null
  return {
    name, id, wheel: q.get('huskWheel'), core: `/workbench/asset/${name}.json`,
    pack: (variant: HuskVariant) => `/workbench/asset/husk/${name}${variant === 'phone' ? '.phone' : ''}.bin`,
  }
}
