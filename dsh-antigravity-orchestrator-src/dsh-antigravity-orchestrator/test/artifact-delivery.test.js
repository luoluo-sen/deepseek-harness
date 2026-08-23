import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, resolve } from 'node:path'
import test from 'node:test'
import {
  AGY_ARTIFACT_RESULT_SCHEMA,
  AGY_ARTIFACT_RESULT_SCHEMA_JSON,
  ARTIFACT_RESULT_LIMITS,
  authorizeArtifactOutputPath,
  deliverStructuredArtifact,
  prepareArtifactDelivery,
  replaceFileAtomically,
  validateAgyArtifactResult,
} from '../lib/artifact-delivery.js'

const validResult = (content = '# Report\n') => ({
  summary: 'Report complete',
  artifact_content: content,
  artifacts: ['report.md'],
  tests: ['node --test'],
  needs_decision: false,
})

async function withTempDir(prefix, work) {
  const dir = await mkdtemp(resolve(tmpdir(), prefix))
  try {
    return await work(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('artifact output path is authorized before delivery planning', async () => {
  await withTempDir('agy-artifact-auth-', async (root) => {
    const parentCwd = resolve(root, 'workspace')
    const sharedRoot = resolve(root, 'shared')
    const outside = resolve(root, 'outside', 'report.md')
    const config = { allowArbitraryCwd: false, allowedRoots: [sharedRoot] }

    assert.equal(
      authorizeArtifactOutputPath('reports/final.md', parentCwd, config),
      resolve(parentCwd, 'reports', 'final.md'),
    )
    assert.equal(
      authorizeArtifactOutputPath(resolve(sharedRoot, 'final.md'), parentCwd, config),
      resolve(sharedRoot, 'final.md'),
    )
    assert.throws(() => authorizeArtifactOutputPath(outside, parentCwd, config), /outside the authorized workspace roots/)
    assert.throws(() => authorizeArtifactOutputPath('   ', parentCwd, config), /non-empty string/)

    const plan = prepareArtifactDelivery({ outputPath: 'reports/final.md', parentCwd, config })
    assert.equal(plan.outputPath, resolve(parentCwd, 'reports', 'final.md'))
    assert.equal(plan.resultSchema, AGY_ARTIFACT_RESULT_SCHEMA)
    assert.equal(plan.resultSchemaJson, AGY_ARTIFACT_RESULT_SCHEMA_JSON)
    assert.ok(plan.resultSchemaJson.length <= ARTIFACT_RESULT_LIMITS.schemaJsonChars)
    assert.match(plan.prompt, /structured_output\.artifact_content/)
    assert.equal(prepareArtifactDelivery({ outputPath: undefined, parentCwd, config }), undefined)
  })
})

test('successful structured output creates the authorized artifact', async () => {
  await withTempDir('agy-artifact-create-', async (root) => {
    const outputPath = resolve(root, 'reports', 'final.md')
    const outcome = await deliverStructuredArtifact({
      outputPath,
      privateArtifactPath: resolve(root, 'run', 'partial-artifact.txt'),
      structuredOutput: validResult('# Created\n'),
      terminalStatus: 'completed',
    }, { suffix: 'create' })

    assert.equal(outcome.kind, 'delivered')
    assert.equal(outcome.path, outputPath)
    assert.equal(outcome.contentBytes, Buffer.byteLength('# Created\n'))
    assert.equal(await readFile(outputPath, 'utf8'), '# Created\n')
    assert.deepEqual(await readdir(dirname(outputPath)), ['final.md'])
  })
})

test('successful delivery replaces an existing target on native Windows', async () => {
  await withTempDir('agy-artifact-overwrite-', async (root) => {
    const outputPath = resolve(root, 'existing.md')
    await writeFile(outputPath, 'old content')

    await deliverStructuredArtifact({
      outputPath,
      privateArtifactPath: resolve(root, 'run', 'partial-artifact.txt'),
      structuredOutput: validResult('new content'),
      terminalStatus: 'completed',
    }, { suffix: 'overwrite' })

    assert.equal(await readFile(outputPath, 'utf8'), 'new content')
    assert.deepEqual(await readdir(root), ['existing.md'])
  })
})

test('malformed, missing, and empty structured content fail without changing the target', async () => {
  await withTempDir('agy-artifact-invalid-', async (root) => {
    const outputPath = resolve(root, 'existing.md')
    await writeFile(outputPath, 'keep me')

    assert.throws(() => validateAgyArtifactResult({ summary: 'missing', needs_decision: false }), /artifact_content must be a string/)
    assert.throws(() => validateAgyArtifactResult(validResult('')), /must not be empty/)
    assert.throws(
      () => validateAgyArtifactResult({ ...validResult('content'), unexpected: true }),
      /unsupported property: unexpected/,
    )
    await assert.rejects(deliverStructuredArtifact({
      outputPath,
      privateArtifactPath: resolve(root, 'run', 'partial-artifact.txt'),
      structuredOutput: { summary: 'missing content', needs_decision: false },
      terminalStatus: 'completed',
    }), /artifact_content must be a string/)
    assert.equal(await readFile(outputPath, 'utf8'), 'keep me')
    assert.deepEqual(await readdir(root), ['existing.md'])
  })
})

test('failed structured output is saved only in the private run artifact', async () => {
  await withTempDir('agy-artifact-partial-', async (root) => {
    const outputPath = resolve(root, 'final.md')
    const privateArtifactPath = resolve(root, 'run-private', 'partial-artifact.txt')
    await writeFile(outputPath, 'published version')

    const outcome = await deliverStructuredArtifact({
      outputPath,
      privateArtifactPath,
      structuredOutput: validResult('unpublished partial'),
      terminalStatus: 'failed',
    }, { suffix: 'partial' })

    assert.equal(outcome.kind, 'failed-output-saved')
    assert.equal(outcome.path, privateArtifactPath)
    assert.equal(await readFile(outputPath, 'utf8'), 'published version')
    assert.equal(await readFile(privateArtifactPath, 'utf8'), 'unpublished partial')
    assert.equal((await stat(privateArtifactPath)).isFile(), true)
    assert.deepEqual(await readdir(dirname(privateArtifactPath)), ['partial-artifact.txt'])

    const withoutOutput = await deliverStructuredArtifact({
      outputPath,
      privateArtifactPath: resolve(root, 'run-private', 'unused.txt'),
      structuredOutput: { summary: 'failed before content', needs_decision: false },
      terminalStatus: 'failed',
    })
    assert.equal(withoutOutput.kind, 'no-failed-output')
    assert.deepEqual(await readdir(dirname(privateArtifactPath)), ['partial-artifact.txt'])

    await assert.rejects(deliverStructuredArtifact({
      outputPath,
      privateArtifactPath: outputPath,
      structuredOutput: validResult('must stay private'),
      terminalStatus: 'failed',
    }), /must not be written to the authorized final target/)
    assert.equal(await readFile(outputPath, 'utf8'), 'published version')
  })
})

test('replacement failure restores the old target and removes same-directory temp files', async () => {
  await withTempDir('agy-artifact-cleanup-', async (root) => {
    const outputPath = resolve(root, 'existing.md')
    await writeFile(outputPath, 'old content')
    const nativeFs = await import('node:fs/promises')
    let renameCall = 0
    const fileSystem = {
      ...nativeFs,
      async rename(from, to) {
        renameCall += 1
        if (renameCall === 1) {
          const error = new Error('simulate Windows existing-target behavior')
          error.code = 'EEXIST'
          throw error
        }
        if (renameCall === 3) {
          const error = new Error('simulated commit failure')
          error.code = 'EIO'
          throw error
        }
        return nativeFs.rename(from, to)
      },
    }

    await assert.rejects(
      replaceFileAtomically(outputPath, 'new content', { fileSystem, suffix: 'rollback' }),
      /simulated commit failure/,
    )
    assert.equal(await readFile(outputPath, 'utf8'), 'old content')
    assert.deepEqual(await readdir(root), ['existing.md'])
  })
})

test('a pre-existing colliding temp file is not deleted', async () => {
  await withTempDir('agy-artifact-collision-', async (root) => {
    const outputPath = resolve(root, 'final.md')
    const collidingTemp = resolve(root, '.final.md.collision.tmp')
    await writeFile(collidingTemp, 'belongs to another writer')

    await assert.rejects(
      replaceFileAtomically(outputPath, 'new content', { suffix: 'collision' }),
      error => error?.code === 'EEXIST',
    )
    assert.equal(await readFile(collidingTemp, 'utf8'), 'belongs to another writer')
    assert.deepEqual(await readdir(root), ['.final.md.collision.tmp'])
  })
})
