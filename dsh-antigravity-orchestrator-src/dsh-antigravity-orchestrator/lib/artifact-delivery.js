import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'
import { assertAllowedCwd } from './utils.js'

export const ARTIFACT_RESULT_LIMITS = Object.freeze({
  schemaJsonChars: 8_192,
  summaryChars: 16_384,
  artifactContentBytes: 8 * 1024 * 1024,
  artifactContentChars: 8 * 1024 * 1024,
  listItems: 100,
  listItemChars: 4_096,
  optionalTextChars: 16_384,
})

export const AGY_ARTIFACT_RESULT_SCHEMA = deepFreeze({
  type: 'object',
  additionalProperties: false,
  properties: {
    summary: { type: 'string', minLength: 1, maxLength: ARTIFACT_RESULT_LIMITS.summaryChars },
    artifact_content: { type: 'string', minLength: 1, maxLength: ARTIFACT_RESULT_LIMITS.artifactContentChars },
    artifacts: {
      type: 'array',
      maxItems: ARTIFACT_RESULT_LIMITS.listItems,
      items: { type: 'string', maxLength: ARTIFACT_RESULT_LIMITS.listItemChars },
    },
    tests: {
      type: 'array',
      maxItems: ARTIFACT_RESULT_LIMITS.listItems,
      items: { type: 'string', maxLength: ARTIFACT_RESULT_LIMITS.listItemChars },
    },
    needs_decision: { type: 'boolean' },
    decision_request: { type: 'string', maxLength: ARTIFACT_RESULT_LIMITS.optionalTextChars },
    next_action: { type: 'string', maxLength: ARTIFACT_RESULT_LIMITS.optionalTextChars },
  },
  required: ['summary', 'artifact_content', 'needs_decision'],
})

export const AGY_ARTIFACT_RESULT_SCHEMA_JSON = JSON.stringify(AGY_ARTIFACT_RESULT_SCHEMA)

if (AGY_ARTIFACT_RESULT_SCHEMA_JSON.length > ARTIFACT_RESULT_LIMITS.schemaJsonChars) {
  throw new Error('AGY artifact result schema exceeds the bounded command argument size')
}

const RESULT_KEYS = new Set(Object.keys(AGY_ARTIFACT_RESULT_SCHEMA.properties))
const WINDOWS_REPLACE_CODES = new Set(['EACCES', 'EEXIST', 'EPERM'])

export function authorizeArtifactOutputPath(outputPath, parentCwd, config = {}) {
  if (outputPath === undefined || outputPath === null) return undefined
  if (typeof outputPath !== 'string' || outputPath.trim() === '') {
    throw new TypeError('output_path must be a non-empty string')
  }
  const base = typeof parentCwd === 'string' && parentCwd.trim() ? parentCwd : process.cwd()
  const targetPath = resolve(base, outputPath)
  assertAllowedCwd(dirname(targetPath), parentCwd, config)
  return targetPath
}

export function prepareArtifactDelivery({ outputPath, parentCwd, config = {} }) {
  const authorizedPath = authorizeArtifactOutputPath(outputPath, parentCwd, config)
  if (!authorizedPath) return undefined
  return Object.freeze({
    outputPath: authorizedPath,
    resultSchema: AGY_ARTIFACT_RESULT_SCHEMA,
    resultSchemaJson: AGY_ARTIFACT_RESULT_SCHEMA_JSON,
    prompt: artifactDeliveryPrompt(authorizedPath),
  })
}

export function validateAgyArtifactResult(structuredOutput) {
  if (!isPlainObject(structuredOutput)) {
    throw new TypeError('AGY result structured_output must be an object')
  }
  for (const key of Object.keys(structuredOutput)) {
    if (!RESULT_KEYS.has(key)) throw new TypeError(`AGY structured_output contains unsupported property: ${key}`)
  }

  const result = {
    summary: requiredString(structuredOutput, 'summary', ARTIFACT_RESULT_LIMITS.summaryChars),
    artifact_content: boundedArtifactContent(structuredOutput.artifact_content, true),
    needs_decision: requiredBoolean(structuredOutput, 'needs_decision'),
  }
  copyStringList(structuredOutput, result, 'artifacts')
  copyStringList(structuredOutput, result, 'tests')
  copyOptionalString(structuredOutput, result, 'decision_request')
  copyOptionalString(structuredOutput, result, 'next_action')
  return deepFreeze(result)
}

export async function deliverStructuredArtifact({
  outputPath,
  privateArtifactPath,
  structuredOutput,
  terminalStatus,
}, options = {}) {
  if (!outputPath) return Object.freeze({ kind: 'none', path: undefined, contentBytes: 0 })
  const targetPath = resolve(outputPath)
  if (terminalStatus === 'completed') {
    const result = validateAgyArtifactResult(structuredOutput)
    await replaceFileAtomically(targetPath, result.artifact_content, options)
    return Object.freeze({
      kind: 'delivered',
      path: targetPath,
      contentBytes: Buffer.byteLength(result.artifact_content),
      result,
    })
  }

  const content = partialArtifactContent(structuredOutput)
  if (content === undefined) {
    return Object.freeze({ kind: 'no-failed-output', path: undefined, contentBytes: 0 })
  }
  if (typeof privateArtifactPath !== 'string' || privateArtifactPath.trim() === '') {
    throw new TypeError('privateArtifactPath is required to preserve failed structured output')
  }
  const privatePath = resolve(privateArtifactPath)
  if (pathsEqual(privatePath, targetPath)) {
    throw new Error('failed structured output must not be written to the authorized final target')
  }
  await replaceFileAtomically(privatePath, content, { ...options, directoryMode: 0o700 })
  return Object.freeze({
    kind: 'failed-output-saved',
    path: privatePath,
    contentBytes: Buffer.byteLength(content),
  })
}

export async function replaceFileAtomically(targetPath, content, options = {}) {
  if (typeof content !== 'string' && !Buffer.isBuffer(content) && !(content instanceof Uint8Array)) {
    throw new TypeError('artifact content must be a string, Buffer, or Uint8Array')
  }
  const fileSystem = options.fileSystem ?? fs
  const absoluteTarget = resolve(targetPath)
  const targetDir = dirname(absoluteTarget)
  const suffix = safeSuffix(options.suffix ?? randomUUID())
  const tempPath = resolve(targetDir, `.${basename(absoluteTarget)}.${suffix}.tmp`)
  const backupPath = resolve(targetDir, `.${basename(absoluteTarget)}.${suffix}.bak`)

  await fileSystem.mkdir(targetDir, { recursive: true, mode: options.directoryMode })
  await writePrivateTemp(fileSystem, tempPath, content)
  try {
    await replaceTemp(fileSystem, tempPath, absoluteTarget, backupPath)
  } catch (error) {
    const cleanupError = await removeIfPresent(fileSystem, tempPath)
    if (cleanupError) {
      throw new AggregateError([error, cleanupError], `artifact replacement failed and temporary cleanup also failed: ${absoluteTarget}`)
    }
    throw error
  }
  return absoluteTarget
}

function artifactDeliveryPrompt(outputPath) {
  return `Final-deliverable protocol: do not use AGY file tools to write ${JSON.stringify(outputPath)}. Return the complete deliverable in structured_output.artifact_content; the DSH host will validate and atomically replace the authorized target after a successful turn.`
}

function partialArtifactContent(structuredOutput) {
  if (structuredOutput === undefined || structuredOutput === null) return undefined
  if (!isPlainObject(structuredOutput)) {
    throw new TypeError('AGY result structured_output must be an object')
  }
  if (!Object.hasOwn(structuredOutput, 'artifact_content')) return undefined
  return boundedArtifactContent(structuredOutput.artifact_content, false)
}

function boundedArtifactContent(value, required) {
  if (typeof value !== 'string') throw new TypeError('AGY structured_output.artifact_content must be a string')
  if (value.length === 0) {
    if (!required) return undefined
    throw new TypeError('AGY structured_output.artifact_content must not be empty')
  }
  if (value.length > ARTIFACT_RESULT_LIMITS.artifactContentChars
    || Buffer.byteLength(value) > ARTIFACT_RESULT_LIMITS.artifactContentBytes) {
    throw new RangeError(`AGY structured_output.artifact_content exceeds ${ARTIFACT_RESULT_LIMITS.artifactContentBytes} bytes`)
  }
  return value
}

function requiredString(value, key, maxLength) {
  const item = value[key]
  if (typeof item !== 'string' || item.length === 0) {
    throw new TypeError(`AGY structured_output.${key} must be a non-empty string`)
  }
  if (item.length > maxLength) throw new RangeError(`AGY structured_output.${key} exceeds ${maxLength} characters`)
  return item
}

function requiredBoolean(value, key) {
  if (typeof value[key] !== 'boolean') throw new TypeError(`AGY structured_output.${key} must be a boolean`)
  return value[key]
}

function copyStringList(source, target, key) {
  if (!Object.hasOwn(source, key)) return
  const value = source[key]
  if (!Array.isArray(value)) throw new TypeError(`AGY structured_output.${key} must be an array`)
  if (value.length > ARTIFACT_RESULT_LIMITS.listItems) {
    throw new RangeError(`AGY structured_output.${key} exceeds ${ARTIFACT_RESULT_LIMITS.listItems} items`)
  }
  target[key] = value.map((item) => {
    if (typeof item !== 'string') throw new TypeError(`AGY structured_output.${key} must contain only strings`)
    if (item.length > ARTIFACT_RESULT_LIMITS.listItemChars) {
      throw new RangeError(`AGY structured_output.${key} item exceeds ${ARTIFACT_RESULT_LIMITS.listItemChars} characters`)
    }
    return item
  })
}

function copyOptionalString(source, target, key) {
  if (!Object.hasOwn(source, key)) return
  const value = source[key]
  if (typeof value !== 'string') throw new TypeError(`AGY structured_output.${key} must be a string`)
  if (value.length > ARTIFACT_RESULT_LIMITS.optionalTextChars) {
    throw new RangeError(`AGY structured_output.${key} exceeds ${ARTIFACT_RESULT_LIMITS.optionalTextChars} characters`)
  }
  target[key] = value
}

async function writePrivateTemp(fileSystem, tempPath, content) {
  const handle = await fileSystem.open(tempPath, 'wx', 0o600)
  let failure
  try {
    await handle.writeFile(content)
    await handle.sync()
  } catch (error) {
    failure = error
  }
  try {
    await handle.close()
  } catch (error) {
    failure = failure
      ? new AggregateError([failure, error], `failed to write and close artifact temp file: ${tempPath}`)
      : error
  }
  if (!failure) return
  const cleanupError = await removeIfPresent(fileSystem, tempPath)
  if (cleanupError) {
    throw new AggregateError([failure, cleanupError], `artifact temp write failed and cleanup also failed: ${tempPath}`)
  }
  throw failure
}

async function replaceTemp(fileSystem, tempPath, targetPath, backupPath) {
  let directRenameError
  try {
    await fileSystem.rename(tempPath, targetPath)
    return
  } catch (error) {
    if (!WINDOWS_REPLACE_CODES.has(error?.code)) throw error
    directRenameError = error
  }

  await assertReplaceableTarget(fileSystem, targetPath, directRenameError)
  await fileSystem.rename(targetPath, backupPath)
  try {
    await fileSystem.rename(tempPath, targetPath)
  } catch (replaceError) {
    try {
      await fileSystem.rename(backupPath, targetPath)
    } catch (restoreError) {
      throw new AggregateError([replaceError, restoreError], `artifact replacement and target restoration failed: ${targetPath}`)
    }
    throw replaceError
  }

  const cleanupError = await removeIfPresent(fileSystem, backupPath)
  if (cleanupError) {
    throw new AggregateError([cleanupError], `artifact target was replaced but backup cleanup failed: ${backupPath}`)
  }
}

async function assertReplaceableTarget(fileSystem, targetPath, directRenameError) {
  let targetStats
  try {
    targetStats = await fileSystem.lstat(targetPath)
  } catch (error) {
    if (error?.code === 'ENOENT') throw directRenameError
    throw error
  }
  if (!targetStats.isFile() && !targetStats.isSymbolicLink()) throw directRenameError
}

async function removeIfPresent(fileSystem, path) {
  try {
    await fileSystem.unlink(path)
    return undefined
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    return error
  }
}

function safeSuffix(value) {
  const suffix = String(value).replace(/[^a-zA-Z0-9_-]/g, '')
  if (!suffix) throw new TypeError('artifact temp suffix must contain a safe character')
  return suffix
}

function pathsEqual(left, right) {
  return process.platform === 'win32'
    ? left.toLowerCase() === right.toLowerCase()
    : left === right
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value
  for (const child of Object.values(value)) deepFreeze(child)
  return Object.freeze(value)
}
