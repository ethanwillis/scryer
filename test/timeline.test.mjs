import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { compileTimeline, validateTimeline } from '../timeline.mjs'

// Only inert Particle/grammar data here. No ScrollCli, user JS, wake(), load(),
// code generation, browser or container. The actual fuse is an integration test.
const scrollEntry = createRequire(import.meta.url).resolve('scroll')
const sdk = createRequire(scrollEntry)
const { Particle } = sdk('scrollsdk/products/Particle.js')
const { HandParsersProgram } = sdk('scrollsdk/products/Parsers.js')
const empty = { version: 1, durationMs: 3000, posterMs: 0, steps: [] }
const compile = source => compileTimeline(new Particle(source).filter(p => p.cue === 'scryer'))
const isInvalid = line => error => error.code === 'invalid_program' &&
  (line === undefined || error.line === line) && !error.message.includes('SENSITIVE') && error.message.length < 160

test('the shipped extension scopes its words inside the standard Scroll grammar', () => {
  const dir = join(dirname(scrollEntry), 'parsers')
  const standard = readdirSync(dir).filter(name => name.endsWith('.parsers')).map(name => readFileSync(join(dir, name), 'utf8'))
  const extension = readFileSync(new URL('../worker/scryer.parsers', import.meta.url), 'utf8')
  const language = new HandParsersProgram([...standard, extension].join('\n'))
  const root = language.rootParserDefinition.cueMapWithDefinitions
  const timeline = root.scryer
  assert.equal(timeline.id, 'scryerTimelineParser')
  assert.equal(timeline.get('extends'), 'abstractScrollParser')
  assert.equal(timeline.get('catchAllParser'), 'scryerUnexpectedParser')
  assert.equal(language.getParserDefinitionByParserId('scryerUnexpectedParser').get('baseParser'), 'errorParser')
  const declarations = timeline.cueMapWithDefinitions
  assert.deepEqual(Object.keys(declarations).sort(), ['at', 'duration', 'input', 'poster'])
  assert.deepEqual(Object.keys(declarations.at.cueMapWithDefinitions).sort(), ['caption', 'click', 'fill'])
  assert.equal(declarations.at.get('catchAllParser'), 'scryerUnexpectedParser')
  assert.equal(root.input.id, 'htmlInputParser') // Existing Scroll form input was not shadowed.
  assert.equal(root.a.cueMapWithDefinitions.rel.get('catchAllAtomType'), 'htmlAnyAtom') // rel is an HTML token list.
  for (const cue of ['script', 'css', 'html']) assert.equal(root[cue].cueMapWithDefinitions.scryer, undefined)
})

test('ordinary playback and a literal spelling of scryer are not scripts', () => {
  for (const source of ['# No timeline', 'scryer', 'script\n scryer\n  at 777', 'css\n scryer', 'html\n scryer'])
    assert.deepEqual(compile(source), empty)
})

test('the editable greeting example compiles to the public replay format', () => {
  const source = readFileSync(new URL('../examples/greeting.scroll', import.meta.url), 'utf8')
  const line = text => source.split('\n').indexOf(text) + 1
  const timeline = compile(source)
  assert.deepEqual(timeline, {
    version: 1, durationMs: 2500, posterMs: 1500,
    steps: [
      { atMs: 0, actions: [{ op: 'caption', text: 'Enter a name.', line: line('  caption Enter a name.') }] },
      { atMs: 500, actions: [{ op: 'fill', id: 'name', text: 'Ada', line: line('  fill #name {person}') }] },
      { atMs: 1000, actions: [
        { op: 'click', id: 'greet', line: line('  click #greet') },
        { op: 'caption', text: 'The app greets Ada.', line: line('  caption The app greets {person}.') }
      ] }
    ]
  })
  const decoded = JSON.parse(JSON.stringify(timeline))
  assert.equal(validateTimeline(decoded), decoded)
})

test('values stay literal and declarations need not precede their uses', () => {
  const source = '# Heading\nscryer\n at 100\n  fill #f_0- {constructor}\n  caption  {other} {constructor} \n  caption\n input other $&\n input constructor {other} <em> +  %\n poster 200\n duration 300'
  assert.deepEqual(compile(source), {
    version: 1, durationMs: 300, posterMs: 200,
    steps: [{ atMs: 100, actions: [
      { op: 'fill', id: 'f_0-', text: '{other} <em> +  %', line: 4 },
      { op: 'caption', text: ' $& {other} <em> +  % ', line: 5 },
      { op: 'caption', text: '', line: 6 }
    ] }]
  })
  assert.throws(() => compile('scryer\n at 0\n  caption {toString}'), isInvalid(3))
})

test('malformed declarations and actions identify the offending source line', () => {
  const cases = [
    ['scryer SENSITIVE', 1], ['# First\nscryer\nscryer', 3],
    ['scryer\n duration 0', 2], ['scryer\n duration 10100', 2], ['scryer\n duration 101', 2],
    ['scryer\n duration 100\n duration 200', 3], ['scryer\n poster 0\n poster 0', 3],
    ['scryer\n poster 100\n duration 100', 2], ['scryer\n poster -100', 2],
    ['scryer\n duration', 2], ['scryer\n duration 1e3', 2], ['scryer\n poster 100.0', 2],
    ['scryer\n at 0 100\n  caption', 2], ['scryer\n at 99\n  caption', 2],
    ['scryer\n at 3000\n  caption', 2], ['scryer\n at 0', 2], ['scryer\n at 0\n  caption\n at 0\n  caption', 4],
    ['scryer\n at 200\n  caption\n at 100\n  caption', 4], ['scryer\n click #id', 2],
    ['scryer\n at 0\n  input who me', 3], ['scryer\n at 0\n  unknown SENSITIVE', 3],
    ['scryer\n at 0\n  caption\n   click #no', 4], ['scryer\n input a x\n  at 0', 3],
    ['scryer\n input name', 2], ['scryer\n input 2who x', 2], ['scryer\n input __proto__ x', 2],
    [`scryer\n input ${'a'.repeat(33)} text`, 2], ['scryer\n input a x\n input a SENSITIVE', 3],
    ['scryer\n at 0\n  fill #name', 3], ['scryer\n at 0\n  click', 3], ['scryer\n at 0\n  click #a extra', 3],
    ['scryer\n at 0\n  click #a#b', 3], ['scryer\n at 0\n  fill .name text', 3],
    ['scryer\n at 0\n  click #1', 3], [`scryer\n at 0\n  click #${'a'.repeat(65)}`, 3],
    ['scryer\n at 0\n  caption {SENSITIVE}', 3], ['scryer\n at 0\n  fill #a {SENSITIVE}', 3]
  ]
  for (const [source, line] of cases) assert.throws(() => compile(source), isInvalid(line), source)
})

test('literal and expanded budgets count code points; inputs and actions have total caps', () => {
  const text = '\u{10437}'.repeat(256)
  const declare = value => `scryer\n input a ${value}\n at 0\n  caption {a}`
  assert.equal(compile(declare(text)).steps[0].actions[0].text, text)
  assert.throws(() => compile(declare(text + '!')), isInvalid(2))
  assert.throws(() => compile(declare(text) + '{a}'), isInvalid(4))
  const labels = Array.from({ length: 16 }, (_, i) => ` input n${i} value`)
  assert.deepEqual(compile(['scryer', ...labels].join('\n')), empty)
  assert.throws(() => compile(['scryer', ...labels, ' input last value'].join('\n')), isInvalid(18))
  const actions = 'scryer\n at 0' + '\n  caption'.repeat(100)
  assert.equal(compile(actions).steps[0].actions.length, 100)
  assert.throws(() => compile(actions + '\n at 100\n  caption'), isInvalid(104))
  assert.equal(compile('scryer\n duration 10000\n poster 9900').posterMs, 9900)
})

test('the capture boundary admits only the exact versioned replay shape', () => {
  const steps = [{ atMs: 0, actions: [{ op: 'caption', text: '', line: 3 }] }]
  const clip = patch => ({ ...empty, steps, ...patch })
  const action = value => clip({ steps: [{ atMs: 0, actions: [value] }] })
  const badClips = [
    null, [], {}, clip({ version: '1' }), clip({ script: 'SENSITIVE' }), clip({ durationMs: 0 }),
    clip({ durationMs: 101 }), clip({ durationMs: 10100 }), clip({ posterMs: '100' }),
    clip({ posterMs: 3000 }), clip({ posterMs: -100 }), clip({ steps: {} }), clip({ steps: [null] }),
    clip({ steps: [{ ...steps[0], atMs: 1 }] }), clip({ steps: [{ ...steps[0], atMs: 3000 }] }),
    clip({ steps: [steps[0], steps[0]] }), clip({ steps: [{ ...steps[0], extra: 1 }] }),
    clip({ steps: [{ atMs: 100, actions: [] }] }), clip({ steps: [{ atMs: 0, actions: Array(101).fill(steps[0].actions[0]) }] }),
    action(null), action({ op: 'eval', text: 'SENSITIVE', line: 3 }), action({ op: 'caption', line: 3 }),
    action({ op: 'caption', text: false, line: 3 }), action({ op: 'caption', text: 'x'.repeat(257), line: 3 }),
    action({ op: 'caption', text: '\ud800', line: 3 }), action({ op: 'caption', text: 'multi\nline', line: 3 }),
    action({ op: 'caption', text: '\0', line: 3 }), action({ op: 'caption', text: '', line: 0 }),
    action({ op: 'caption', text: '', line: 1.5 }), action({ op: 'caption', text: '', line: 262146 }),
    action({ op: 'fill', text: '', line: 3 }), action({ op: 'click', id: '#name', line: 3 }),
    action({ op: 'click', id: 'select > option', line: 3 }), action({ op: 'click', id: 'name', line: 3, text: '' })
  ]
  for (const value of badClips) assert.throws(() => validateTimeline(value), isInvalid())
  const valid = action({ op: 'fill', id: 'field', text: '\u{10437}'.repeat(256), line: 3 })
  assert.equal(validateTimeline(valid), valid)
})
