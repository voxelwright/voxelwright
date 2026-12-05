function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function hasFields(value, fields) {
  return isObject(value) && Object.keys(value).length === fields.length &&
    fields.every((field) => Object.hasOwn(value, field))
}

function isText(value) {
  return typeof value === 'string' && value.trim().length > 0
}

function isScore(value) {
  return Number.isFinite(value) && value >= 1 && value <= 10
}

export function gradeBoard(reply, key) {
  if (!isObject(key)) throw new Error('judge-key.json must map row keys to A or B')
  const expected = Object.entries(key)
  if (expected.length === 0) throw new Error('judge-key.json has no rows to grade')
  for (const [row, side] of expected) {
    if (!isText(row) || (side !== 'A' && side !== 'B')) {
      throw new Error(`judge-key.json: invalid entry for row ${JSON.stringify(row)}`)
    }
  }

  const fields = Object.hasOwn(reply ?? {}, 'summary') ? ['rows', 'summary'] : ['rows']
  if (!hasFields(reply, fields) || !Array.isArray(reply.rows)) {
    throw new Error('judge return must contain a rows array and an optional summary')
  }
  if (Object.hasOwn(reply, 'summary') && !isText(reply.summary)) {
    throw new Error('judge summary must be nonempty text')
  }
  if (reply.rows.length !== expected.length) {
    throw new Error(`expected ${expected.length} judge rows, got ${reply.rows.length}`)
  }

  const rows = expected.map(([key, ourSide], index) => {
    const row = reply.rows[index]
    if (!isObject(row) || row.key !== key) {
      throw new Error(`row ${index + 1}: expected key ${JSON.stringify(key)}, got ${JSON.stringify(row?.key)}`)
    }
    if (Object.hasOwn(row, 'void')) {
      if (!hasFields(row, ['key', 'void', 'reason']) ||
          !['A', 'B', 'both'].includes(row.void) || !isText(row.reason)) {
        throw new Error(`${key}: void rows need only key, void (A, B or both) and a nonempty reason`)
      }
      const missing = row.void === 'both' ? 'both' : row.void === ourSide ? 'ours' : 'theirs'
      return { key, state: 'void', missing, reason: row.reason }
    }
    if (!hasFields(row, ['key', 'a', 'b', 'lack'])) {
      throw new Error(`${key}: scored rows need only key, a, b and lack`)
    }
    if (!isScore(row.a) || !isScore(row.b)) throw new Error(`${key}: a and b must be numbers from 1 to 10`)
    if (!isText(row.lack)) throw new Error(`${key}: lack must be nonempty text`)
    const [ours, theirs] = ourSide === 'A' ? [row.a, row.b] : [row.b, row.a]
    let state = 'level'
    if (ours >= theirs + 2) state = 'ahead'
    else if (theirs >= ours + 2) state = 'behind'
    return { key, state, ours, theirs, lack: row.lack }
  })
  return { ...reply, rows }
}
