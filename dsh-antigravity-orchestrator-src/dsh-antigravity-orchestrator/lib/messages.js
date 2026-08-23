import { boundContextSummary, createUserMessage } from '@deepseek-ai/dsh-llm'

export function supervisionMessage(text, options = {}) {
  const value = String(text)
  const form = options.form ?? 'notice'
  const source = form === 'snapshot'
    ? {
        kind: 'plugin',
        plugin: 'dsh-antigravity-orchestrator',
        form: 'snapshot',
        sections: [{ name: options.sectionName ?? 'antigravity-runs', text: value }],
      }
    : form === 'notice'
      ? {
          kind: 'plugin',
          plugin: 'dsh-antigravity-orchestrator',
          form: 'notice',
          summary: boundContextSummary(options.summary ?? value.split(/\r?\n/, 1)[0]),
        }
      : { kind: 'plugin', plugin: 'dsh-antigravity-orchestrator' }
  return createUserMessage({
    content: [{ type: 'text', text: value }],
    source,
  })
}

