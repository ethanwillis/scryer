const MAX_INPUTS = 16
const MAX_ACTIONS = 100
const MAX_TEXT = 256 // Unicode code points, not UTF-16 code units.
const MAX_LINE = 256 * 1024 + 1 // A source byte cap also bounds its line numbers.
const NAME = /^[A-Za-z][A-Za-z0-9_]{0,31}$/u
const ID = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/u

const isLine = n => Number.isSafeInteger(n) && n >= 1 && n <= MAX_LINE
const onGrid = n => Number.isSafeInteger(n) && n % 100 === 0
const isDuration = n => onGrid(n) && n >= 100 && n <= 10_000
const inClip = (n, duration) => onGrid(n) && n >= 0 && n < duration

function fail(message, line) {
  throw Object.assign(new Error(message), { code: 'invalid_program', ...(isLine(line) ? { line } : {}) })
}

function checkText(text, line) {
  if (typeof text !== 'string' || text.length > 2 * MAX_TEXT || !text.isWellFormed() ||
      /[\0\r\n]/u.test(text) || [...text].length > MAX_TEXT)
    fail('Use at most 256 Unicode characters of single-line text.', line)
  return text
}

function time(content, line) {
  if (typeof content !== 'string' || !/^[0-9]+$/u.test(content) || !onGrid(Number(content)))
    fail('Use a single time in milliseconds, in increments of 100.', line)
  return Number(content)
}

// The first space separates the argument; every subsequent character belongs to the value.
function tokenAndText(content, line) {
  const end = content?.indexOf(' ') ?? -1
  if (end < 1) fail('Expected a name or target followed by text.', line)
  return [content.slice(0, end), checkText(content.slice(end + 1), line)]
}

function target(token, line) {
  if (typeof token !== 'string' || !token.startsWith('#') || !ID.test(token.slice(1)))
    fail('Use one target ID beginning with # and a letter.', line)
  return token.slice(1)
}

function expand(text, inputs, line) {
  // A callback inserts literal values (including dollar signs); replacements are not rescanned.
  const result = checkText(text, line).replace(/\{([A-Za-z][A-Za-z0-9_]*)\}/gu, (_, name) => {
    if (!inputs.has(name)) fail('This text references an undeclared input.', line)
    return inputs.get(name)
  })
  return checkText(result, line)
}

function leaf(particle, lineOf) {
  if (particle.length) fail('This command cannot contain nested commands.', lineOf(particle.particleAt(0)))
}

// `blocks` are the direct scryerTimelineParser instances of the Scroll program. No raw
// source scan: a line in a script, CSS or HTML block is never a timeline declaration.
export function compileTimeline(blocks, lineOf = particle => particle.lineNumber) {
  const timeline = { version: 1, durationMs: 3000, posterMs: 0, steps: [] }
  if (!blocks.length) return timeline
  if (blocks.length > 1) fail('Only one timeline is allowed.', lineOf(blocks[1]))
  const [block] = blocks
  if (block.content !== undefined) fail('The scryer declaration takes no arguments.', lineOf(block))

  const inputs = new Map()
  let durationLine, posterLine
  const times = []
  for (const node of block.getSubparticles()) {
    const line = lineOf(node)
    switch (node.cue) {
      case 'input': {
        leaf(node, lineOf)
        const [name, value] = tokenAndText(node.content, line)
        if (!NAME.test(name)) fail('Invalid timeline input name.', line)
        if (inputs.has(name)) fail('Timeline input names must be unique.', line)
        if (inputs.size >= MAX_INPUTS) fail('Use at most 16 timeline inputs.', line)
        inputs.set(name, value)
        break
      }
      case 'duration':
        leaf(node, lineOf)
        if (durationLine !== undefined) fail('Specify duration only once.', line)
        durationLine = line
        timeline.durationMs = time(node.content, line)
        if (!isDuration(timeline.durationMs)) fail('Duration must be between 100 and 10000 ms.', line)
        break
      case 'poster':
        leaf(node, lineOf)
        if (posterLine !== undefined) fail('Specify poster only once.', line)
        posterLine = line
        timeline.posterMs = time(node.content, line)
        break
      case 'at':
        if (!node.length) fail('Each at block needs at least one action.', line)
        if (times.length >= MAX_ACTIONS) fail('Use at most 100 timeline actions.', line)
        times.push(node)
        break
      default:
        fail('Unknown or misplaced timeline declaration.', line)
    }
  }

  if (!inClip(timeline.posterMs, timeline.durationMs)) fail('Poster time must be inside the clip.', posterLine)
  let previous = -1, count = 0
  for (const node of times) {
    const line = lineOf(node)
    const atMs = time(node.content, line)
    if (!inClip(atMs, timeline.durationMs)) fail('Action time must be inside the clip.', line)
    if (atMs <= previous) fail('Action times must be strictly increasing.', line)
    previous = atMs
    const actions = []
    for (const action of node.getSubparticles()) {
      const line = lineOf(action)
      leaf(action, lineOf)
      if (++count > MAX_ACTIONS) fail('Use at most 100 timeline actions.', line)
      const op = action.cue
      if (op === 'caption') {
        actions.push({ op, text: expand(action.content ?? '', inputs, line), line })
      } else if (op === 'click') {
        actions.push({ op, id: target(action.content, line), line })
      } else if (op === 'fill') {
        const [token, value] = tokenAndText(action.content, line)
        actions.push({ op, id: target(token, line), text: expand(value, inputs, line), line })
      } else fail('Unknown or misplaced timeline action.', line)
    }
    timeline.steps.push({ atMs, actions })
  }
  return timeline
}

function record(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
}

// Recheck the entire wire representation after JSON decoding. The compiler is not trusted.
export function validateTimeline(value) {
  const bad = line => fail('Invalid compiled timeline.', line)
  if (!record(value, ['version', 'durationMs', 'posterMs', 'steps']) || value.version !== 1 ||
      !isDuration(value.durationMs) || !inClip(value.posterMs, value.durationMs) ||
      !Array.isArray(value.steps) || value.steps.length > MAX_ACTIONS) bad()

  let previous = -1, count = 0
  for (const step of value.steps) {
    if (!record(step, ['atMs', 'actions']) || !inClip(step.atMs, value.durationMs) ||
        step.atMs <= previous || !Array.isArray(step.actions) || !step.actions.length ||
        step.actions.length > MAX_ACTIONS - count) bad()
    previous = step.atMs
    count += step.actions.length
    for (const action of step.actions) {
      const line = action?.line
      if (!isLine(line)) bad()
      switch (action.op) {
        case 'caption':
          if (!record(action, ['op', 'text', 'line'])) bad(line)
          checkText(action.text, line)
          break
        case 'fill':
          if (!record(action, ['op', 'id', 'text', 'line']) || typeof action.id !== 'string' || !ID.test(action.id)) bad(line)
          checkText(action.text, line)
          break
        case 'click':
          if (!record(action, ['op', 'id', 'line']) || typeof action.id !== 'string' || !ID.test(action.id)) bad(line)
          break
        default:
          bad(line)
      }
    }
  }
  return value
}
