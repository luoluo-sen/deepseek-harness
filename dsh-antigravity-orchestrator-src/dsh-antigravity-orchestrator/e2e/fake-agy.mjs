#!/usr/bin/env node

import { appendFileSync, writeFileSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'

const args = process.argv.slice(2)
const envFile = process.env.E2E_ENV_FILE
if (envFile) {
  appendFileSync(envFile, `${JSON.stringify({
    args,
    HTTP_PROXY: process.env.HTTP_PROXY || '',
    HTTPS_PROXY: process.env.HTTPS_PROXY || '',
    ALL_PROXY: process.env.ALL_PROXY || '',
    http_proxy: process.env.http_proxy || '',
    https_proxy: process.env.https_proxy || '',
    all_proxy: process.env.all_proxy || '',
    NO_PROXY: process.env.NO_PROXY || '',
    no_proxy: process.env.no_proxy || '',
  })}\n`)
}

if (args.includes('models')) {
  process.stdout.write('gemini-e2e-flash\ngemini-e2e-pro\n')
  process.exit(0)
}

if (args.includes('agents')) {
  process.stdout.write('e2e-coder\ne2e-reviewer\n')
  process.exit(0)
}

if (args.includes('--input-format')) {
  const permissionMode = process.env.E2E_PERMISSION_MODE || (args.includes('--dangerously-skip-permissions')
    ? 'always-proceed'
    : args.includes('--sandbox')
      ? 'proceed-in-sandbox'
      : 'request-review')
  if (process.env.E2E_NEVER_EXIT === '1') {
    process.stdout.write(`${JSON.stringify({ event: 'init', permission_mode: permissionMode, conversation_id: `conv-${process.env.E2E_ACCOUNT_ID || 'never'}` })}\n`)
    process.stdin.resume()
    setInterval(() => {}, 1_000)
    await new Promise(() => {})
  }
  if (process.env.E2E_PERSISTENT === '1') {
    process.stdout.write(`${JSON.stringify({ event: 'init', permission_mode: permissionMode, conversation_id: `conv-${process.env.E2E_ACCOUNT_ID || 'persistent'}` })}\n`)
    let buffer = ''
    let step = 0
    const emitTurn = value => {
      const account = process.env.E2E_ACCOUNT_ID || 'persistent'
      process.stdout.write(`${JSON.stringify({ event: 'step_update', step_update: { conversation_id: `conv-${account}`, step_index: step++, step_type: 'tool', state: 'DONE', tool_name: 'persistent-step' } })}\n`)
      process.stdout.write(`${JSON.stringify({ event: 'result', result: { status: 'SUCCESS', conversation_id: `conv-${account}`, response: `persistent:${value}` } })}\n`)
    }
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', chunk => {
      buffer += chunk
      let index
      while ((index = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, index)
        buffer = buffer.slice(index + 1)
        if (!line.trim()) continue
        try { emitTurn(JSON.parse(line).message.content) } catch { process.stderr.write('malformed persistent prompt\n') }
      }
    })
    process.stdin.on('end', () => process.exit(0))
    await new Promise(() => {})
  }
  await new Promise(resolveDone => {
    let input = ''
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', chunk => { input += chunk })
    process.stdin.on('end', () => {
      let task = 'unknown'
      try { task = JSON.parse(input).message.content } catch {}
      const account = process.env.E2E_ACCOUNT_ID || 'unknown'
      let status = process.env.E2E_FAILURE_WITH_OUTPUT === '1' ? 'FAILED' : 'SUCCESS'
      let error
      if (process.env.E2E_WRITE_PATH) {
        const target = isAbsolute(process.env.E2E_WRITE_PATH)
          ? process.env.E2E_WRITE_PATH
          : resolve(process.cwd(), process.env.E2E_WRITE_PATH)
        const relativeTarget = relative(process.cwd(), target)
        const outsideWorkspace = relativeTarget === '..'
          || relativeTarget.startsWith(`..${sep}`)
          || isAbsolute(relativeTarget)
        if (args.includes('--sandbox') && outsideWorkspace) {
          status = 'FAILED'
          error = 'sandbox denied write outside authorized workspace'
        } else {
          try {
            writeFileSync(target, 'fake AGY authorized write\n')
          } catch (writeError) {
            status = 'FAILED'
            error = `write failed: ${writeError.message}`
          }
        }
      }
      process.stdout.write(`${JSON.stringify({ event: 'init', permission_mode: permissionMode, conversation_id: `conv-${account}` })}\n`)
      process.stdout.write(`${JSON.stringify({ event: 'step_update', step_update: { conversation_id: `conv-${account}`, step_index: 0, step_type: 'agent_response', state: 'DONE', duration_seconds: 2, usage: { input_tokens: 1000, output_tokens: 100, thinking_tokens: 20, cache_read_tokens: 2000, total_tokens: 1100 } } })}\n`)
      process.stdout.write(`${JSON.stringify({ event: 'step_update', step_update: { step_index: 0, step_type: 'tool', state: 'DONE', tool_name: 'e2e-probe' } })}\n`)
      process.stdout.write(`${JSON.stringify({ event: 'step_update', step_update: { conversation_id: `conv-${account}`, step_index: 2, step_type: 'agent_response', state: 'DONE', duration_seconds: 3, usage: { input_tokens: 800, output_tokens: 200, thinking_tokens: 50, cache_read_tokens: 3000, total_tokens: 1000 } } })}\n`)
      if (!error && process.env.E2E_FAILURE_WITH_OUTPUT === '1') error = 'simulated protocol failure'
      process.stdout.write(`${JSON.stringify({ event: 'result', result: { status, conversation_id: `conv-${account}`, response: `completed:${task}`, error, structured_output: args.includes('--json-schema') ? { summary: `structured:${task}`, artifact_content: `# ${task}\n\nstructured artifact\n`, needs_decision: false, tests: ['fake-test'] } : undefined, duration_seconds: 5, usage: { input_tokens: 1800, output_tokens: 300, thinking_tokens: 70, cache_read_tokens: 5000, total_tokens: 2100 } } })}\n`)
      resolveDone()
    })
  })
  process.exit(0)
}

process.stdin.setEncoding('utf8')
process.stdout.write('Welcome to the Antigravity CLI. You are currently not signed in.\n')
process.stdout.write('Select login method:\n > 1. Google OAuth\n   2. Use a Google Cloud project\n[Use arrow keys to navigate, Enter to select]\n')
let selected = false
let received = ''
let awaitingTrust = false
process.stdin.on('data', chunk => {
  const text = String(chunk)
  if (!selected && (text.includes('\r') || text.includes('\n') || text.includes('\u001b[B'))) {
    selected = true
    const authUrl = 'https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com&code_challenge=e2e-challenge&code_challenge_method=S256&prompt=consent&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&scope=https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fcloud-platform&state=e2e'
    process.stdout.write(`METHOD_SELECTED\nOpen the URL below in your browser:\n${authUrl.slice(0, 118)}\n${authUrl.slice(118)}\nPaste the authorization code:\n`)
    return
  }
  if (selected) {
    if (awaitingTrust && (text.includes('\r') || text.includes('\n'))) {
      process.stdout.write('TRUST_CONFIRMED\nAUTH_COMPLETE\n')
      setTimeout(() => process.exit(0), 20)
      return
    }
    received += text.replace(/[\r\n]/g, '')
    if (received.includes('E2E-CODE')) {
      awaitingTrust = true
      process.stdout.write('Accessing workspace:\n\nDo you trust the contents of this project?\n\n> Yes, I trust this folder\n  No, exit\n\n')
    }
  }
})
