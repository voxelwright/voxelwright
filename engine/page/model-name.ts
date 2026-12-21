// Which strings may name a car model in a query, a manifest or a URL path: short, no separators, never an off switch.
const VALID_MODEL_NAME = /^[a-z0-9_-]{1,80}$/i
export const isValidName = (name: string) => VALID_MODEL_NAME.test(name) && name !== '0' && name !== 'false'
