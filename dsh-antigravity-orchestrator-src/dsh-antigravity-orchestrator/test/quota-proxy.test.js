import assert from 'node:assert/strict'
import test from 'node:test'
import { createQuotaProxyAgent } from '../lib/quota.js'

test('quota requests use the explicitly resolved account proxy', async () => {
  const proxy = 'socks5://proxy.example:1080'
  const agent = createQuotaProxyAgent(proxy)

  assert.ok(agent)
  assert.equal(await agent.getProxyForUrl('https://cloudcode-pa.googleapis.com'), proxy)
  agent.destroy()
})

test('quota requests retain native direct networking without a proxy', () => {
  assert.equal(createQuotaProxyAgent(''), undefined)
  assert.equal(createQuotaProxyAgent('   '), undefined)
})
