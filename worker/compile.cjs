'use strict'

// This entry point belongs in the disposable runsc image, never the web server.
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { createRequire } = require('node:module')
const { Console } = require('node:console')
const DOC = '/tmp/job/index.scroll'
const FAMILY_FEUD_IMPORT = 'https://scroll.surf/microlangs/familyFeud.parsers'
const MAX_SOURCE = 256 * 1024
const MAX_RESULT = 2 * 1024 * 1024

// Only our final envelope uses stdout. The broker must still distrust every byte:
// the submitted program can run code in this process, including during fusion.
const respond = process.stdout.write.bind(process.stdout)
process.stdout.write = process.stderr.write.bind(process.stderr)
globalThis.console = new Console({ stdout: process.stderr, stderr: process.stderr })
let reportedCompilerError = false
const logPrivateError = console.error.bind(console)
console.error = (...args) => {
  // Some Scroll hooks and buildHtml catch exceptions and log them instead of
  // failing the build. Do not publish their partial output as a successful page.
  if (args.some(value => value instanceof Error)) reportedCompilerError = true
  logPrivateError(...args)
}

const publicErrors = new WeakMap()
function invalid(message, line) {
  const error = Object.assign(new Error(message), { code: 'invalid_program' })
  if (Number.isSafeInteger(line) && line > 0 && line <= MAX_SOURCE + 1) error.line = line
  publicErrors.set(error, { error: 'invalid_program', message, line: error.line })
  return error
}

function requireWorkerProfile() {
  const p = process.permission
  if (process.platform !== 'linux' || process.getuid() === 0 || process.versions.node.split('.')[0] !== '24' ||
      !process.execArgv.includes('--permission') || !p || p.has('fs.read') || p.has('fs.write') ||
      p.has('child') || p.has('worker') || p.has('fs.write', __filename) || p.has('fs.read', '/etc/passwd') ||
      process.execArgv.some(arg => /^--(?:allow-addons|allow-wasi|allow-inspector|permission-audit)(?:=|$)/.test(arg)))
    throw new Error('Restricted compiler profile required.')
}

async function readSource() {
  const parts = []
  let length = 0
  for await (const part of process.stdin) {
    length += part.length
    if (length > MAX_SOURCE) throw invalid('The Scroll document exceeds the source limit.')
    parts.push(part)
  }
  let source
  try { source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(parts, length)) }
  catch { throw invalid('The Scroll document must be UTF-8.') }
  if (!source.trim() || source.includes('\0')) throw invalid('A nonempty Scroll document without NUL is required.')
  // Only a literal, unindented import selects code built into this image. Do this
  // before macro expansion or CR removal. Indented script/HTML text is not an import.
  let familyFeud = false
  if (source.includes(FAMILY_FEUD_IMPORT)) {
    const lines = source.split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      if (lines[i] !== FAMILY_FEUD_IMPORT) continue
      if (lines[i + 1]?.startsWith(' ')) throw invalid('The bundled parser import takes no options.', i + 1)
      lines[i] = '//' // One inert particle; all following diagnostics keep their physical line.
      familyFeud = true
    }
    if (familyFeud) source = lines.join('\n')
  }
  // Match the pinned SDK's appendFromStream normalization for both dispatch and diagnostics.
  return { source: source.replace(/\r/g, ''), familyFeud }
}

// Match the parser the standard grammar actually selected, including descendants
// (e.g. quickImportParser and parsersImportParser). Browser script/style/image
// references are not build-time reads. No cue/filename search inside literal code.
const deniedFamilies = new Set([
  'importParser', 'useParserPoolParser', 'scrollImportedParser', 'loadConceptsParser',
  'fetchParser', 'runScriptParser',
  'clocParser', 'buildPdfParser', 'stampParser', 'toStampParser', 'scrollDiskParser',
  'abstractInlineFileParser', 'quickIncludeHtmlParser', 'codeFromFileParser',
  'jsonScriptParser', 'prismFromFileParser', 'quickTableParser', 'vegaSampleDataParser',
  'assertSilenceBelowErrorsParser'
])
const deniedClasses = new WeakMap()
function denied(Type) {
  if (!deniedClasses.has(Type)) {
    let cls = Type
    while (cls && !deniedFamilies.has(cls.name)) cls = Object.getPrototypeOf(cls)
    deniedClasses.set(Type, !!cls)
  }
  return deniedClasses.get(Type)
}

// The SDK's default memory store also resolves network URLs. Replace the program's
// storage authority, not the installed parser loader. Keep the sole named file
// virtual; neither user filenames nor build products are opened on disk.
function confineFiles(sfs, program, source, forbid) {
  const only = path => { if (path !== DOC) forbid() }
  sfs.read = sfs.createReadStream = async path => { only(path); return source }
  sfs.exists = async path => { only(path); return true }
  sfs.getCTime = sfs.getMTime = async path => { only(path); return 1 }
  sfs.list = async path => { if (path !== '/tmp/job/' && path !== '/tmp/job') forbid(); return [DOC] }
  const getFile = sfs.getFile.bind(sfs)
  sfs.getFile = path => { only(path); return getFile(path) }
  sfs.write = sfs.writeProduct = () => forbid()
  program.readFile = program.readSyncFromFileOrUrl = path => {
    if (path !== DOC && path !== 'index.scroll') forbid()
    return source
  }
  // Some pure table providers call root.fetch on non-URLs; Scroll treats those as literals.
  program.fetch = async value => { if (/^https?:/i.test(value)) forbid() }
  program.fetchNode = program.downloadToDisk = globalThis.fetch = () => forbid()
  Object.defineProperty(program, 'lastCommitTime', { get: () => forbid() })
}

// ScrollSDK 108 selects a class before it constructs the particle and calls wake().
// Guard actual dispatch, including synchronous insertions and generated blocks.
// This is an admission policy for Scroll directives, NOT a JS security boundary.
function guardFusion(program, Particle, source) {
  const origins = new WeakMap()
  const pool = Particle.ParserPool.prototype
  const append = pool.appendParticleAsync
  const select = pool._getMatchingParser
  const transform = program._transformAndAppendBlockAsync
  if (typeof select !== 'function' || typeof append !== 'function' || typeof transform !== 'function')
    throw new Error('Unsupported ScrollSDK.')
  let scope, inputOffset = 0, nextLine = 1, fault
  function forbid(line = scope?.line) {
    fault ??= invalid('This directive needs a capability unavailable to a single-file render.', line)
    throw fault
  }
  pool._getMatchingParser = function (block, parent, index, separator) {
    const Type = select.call(this, block, parent, index, separator)
    if (parent.root === program) {
      if (denied(Type)) forbid(scope?.line ?? origins.get(parent))
      if (Type.name === 'scryerTimelineParser' && parent !== program) {
        fault ??= invalid('Declare the timeline at the top level.', scope?.line ?? origins.get(parent))
        throw fault
      }
    }
    return Type
  }

  // The stream parser works in complete top-level blocks. Record physical lines,
  // including indented blank lines which the SDK can omit from particle.lineNumber.
  // A macro/eval result that has no source line of its own points to its call site.
  program._transformAndAppendBlockAsync = async function (raw) {
    const outer = scope
    const authored = !outer && inputOffset <= source.length
    const first = authored ? nextLine : outer?.line ?? 1
    const physical = authored ? raw.split('\n') : undefined
    if (authored) {
      inputOffset += raw.length + 1
      nextLine += physical.length
    }
    scope = { raw, physical, first, cursor: 0, line: first }
    try { return await transform.call(this, raw) } finally { scope = outer }
  }
  pool.appendParticleAsync = async function (parent, block) {
    if (parent.root !== program) return append.call(this, parent, block)
    const frame = scope ?? { line: origins.get(parent) ?? 1 }
    if (parent === program && frame.physical && block !== frame.raw) {
      // A textual macro that does not add/remove lines still has exact positions.
      const expanded = block.split('\n')
      frame.physical = expanded.length === frame.physical.length ? expanded : undefined
    }
    const previous = frame.line
    if (frame.physical && frame.cursor < frame.physical.length) {
      const end = block.indexOf('\n')
      const text = (parent === program ? '' : parent.indentation + ' ') + (end < 0 ? block : block.slice(0, end))
      while (frame.cursor < frame.physical.length && frame.physical[frame.cursor] !== text && /^ *$/.test(frame.physical[frame.cursor])) frame.cursor++
      if (frame.physical[frame.cursor] === text) frame.line = frame.first + frame.cursor++
    }
    const line = frame.line
    try {
      const p = await append.call(this, parent, block)
      origins.set(p, line)
      return p
    } catch (error) {
      fault ??= publicErrors.has(error) ? error : invalid('Scroll could not compile this declaration.', line)
      throw fault
    } finally { frame.line = previous }
  }
  return {
    forbid,
    check() { if (fault) throw fault }, // Upstream hooks can catch their own exceptions.
    line(p) { return origins.get(p) ?? p.lineNumber },
    restore() {
      pool._getMatchingParser = select
      pool.appendParticleAsync = append
      delete program._transformAndAppendBlockAsync
    }
  }
}

function inspectProgram(program, guard) {
  let buildCommand, htmlCommand = false
  for (const p of program.getTopDownArrayIterator()) {
    const type = p.constructor.name
    // Recheck the completed tree: a computation can also insert particles synchronously.
    if (denied(p.constructor)) guard.forbid(guard.line(p))
    if (type === 'scrollTableParser' && (p.getAtom(1) || !p.has('data'))) guard.forbid(guard.line(p))
    if (type === 'scryerTimelineParser' && p.parent !== program) throw invalid('Declare the timeline at the top level.', guard.line(p))
    if (p.parent === program && p.cue === 'scryer' && type !== 'scryerTimelineParser')
      throw invalid('The scryer declaration cannot be redefined.', guard.line(p))
    if (p.doesExtend('scrollImageParser')) {
      // A missing optional image is not a build-time file capability. Preserve its
      // URL and explicit dimensions; do not stat it to guess its intrinsic size.
      p._dimensions = {}
    }
    if (p.parent === program && p.doesExtend('abstractBuildCommandParser')) {
      buildCommand ??= p
      if (type === 'buildHtmlParser') htmlCommand = true
    }
  }
  const nonHtml = program.getParticle('importOnly') ?? (!program.buildsHtml && program.getParticle('permalink'))
  if (nonHtml || (!htmlCommand && buildCommand))
    throw invalid('This Scroll document does not produce an HTML page.', guard.line(nonHtml || buildCommand))
}

function metadata(value, max) {
  if (typeof value !== 'string' || !value.isWellFormed()) throw invalid('Invalid Scroll metadata.')
  let result = '', length = 0
  for (const ch of value) {
    if (length++ === max) break
    result += ch
  }
  return result
}

async function run() {
  requireWorkerProfile()
  const { ScrollCli } = require('scroll')
  const sdk = createRequire(require.resolve('scroll'))
  const { Particle } = sdk('scrollsdk/products/Particle.js')
  const { compileTimeline, validateTimeline } = await import('../timeline.mjs')
  const grammar = readFileSync(join(__dirname, 'scryer.parsers'), 'utf8')
  const { source, familyFeud } = await readSource()
  const cli = new ScrollCli()
  const sfs = cli.initFs({ [DOC]: source })
  const parsers = [sfs.defaultParserCode, grammar]
  if (familyFeud) parsers.push(readFileSync(join(__dirname, 'familyFeud.parsers'), 'utf8'))
  sfs.setDefaultParserFromString(parsers.join('\n'))
  const file = await sfs.getFile(DOC)
  const guard = guardFusion(file.scrollProgram, Particle, source)
  confineFiles(sfs, file.scrollProgram, source, guard.forbid)
  try {
    const { scrollProgram: program } = await sfs.getFusedFile(DOC)
    guard.check()
    inspectProgram(program, guard)
    await program.load()
    const blocks = program.filter(p => p.constructor.name === 'scryerTimelineParser')
    let timeline
    try { timeline = validateTimeline(compileTimeline(blocks, guard.line)) }
    catch (error) { throw invalid('Invalid Scryer timeline declaration or action.', error?.line) }
    for (const errors of program.getAllErrorsIterator()) {
      const p = errors[0].getParticle()
      throw invalid('Scroll reported an invalid declaration.', guard.line(p))
    }

    const html = program.asHtml
    if (typeof html !== 'string' || !html.trim() || !html.isWellFormed() || Buffer.byteLength(html) > MAX_RESULT)
      throw invalid('The compiled HTML is empty, invalid or exceeds the result limit.')
    // Avoid using the implementation's virtual filename as a user-supplied page title.
    const title = metadata(program.getFromParserId('scrollTitleParser') ? program.title : '', 160)
    const description = metadata(program.description, 320)
    const json = JSON.stringify({ html, title, description, timeline })
    if (Buffer.byteLength(json) > MAX_RESULT) throw invalid('The compiled document exceeds the result limit.')
    guard.check()
    if (reportedCompilerError) throw invalid('Scroll reported a compilation error.')
    return json
  } catch (error) {
    guard.check()
    if (publicErrors.has(error)) throw error
    // Scroll/JS errors can contain program text, filenames and stack traces.
    throw invalid('Scroll could not compile this document.')
  } finally { guard.restore() }
}

run().then(json => respond(json), error => {
  if (publicErrors.has(error)) {
    process.exitCode = 2
    respond(JSON.stringify(publicErrors.get(error)))
  } else {
    process.exitCode = 1
    console.error('Scryer compiler initialization failed.')
  }
})
