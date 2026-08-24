const state = { data: null, view: 'overview', owner: localStorage.getItem('agy.ownerSessionId') || '', adminToken: sessionStorage.getItem('agy.adminToken') || '' }
const $ = selector => document.querySelector(selector)
const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[char]))

async function api(path, options) {
  const headers = new Headers(options?.headers)
  if (state.adminToken) headers.set('x-agy-admin-token', state.adminToken)
  const response = await fetch(path, { cache: 'no-store', credentials: 'same-origin', ...options, headers })
  const body = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(body.error || `HTTP ${response.status}`)
  return body
}

function setError(error) {
  const element = $('#error')
  element.textContent = error ? error.message : ''
  element.hidden = !error
  $('#connection').textContent = error ? '错误' : '已连接'
  $('#connection').className = `status ${error ? 'bad' : 'good'}`
}

async function load() {
  try {
    const data = await api('./api/state')
    data.runs = state.owner
      ? (await api(`./api/runs?ownerSessionId=${encodeURIComponent(state.owner)}`)).runs || []
      : []
    state.data = data
    setError(null)
    render()
  } catch (error) { setError(error) }
}

function render() {
  const data = state.data
  if (!data) return
  const accounts = data.accounts || []
  const runs = state.owner ? (data.runs || []) : []
  const active = runs.filter(run => ['starting','running','canceling'].includes(run.status)).length
  const terminal = runs.filter(run => ['completed','failed','canceled','orphaned'].includes(run.status)).length
  $('#metrics').innerHTML = [['账号',accounts.length],['活动运行',active],['终态运行',terminal],['事件事实源','v1']].map(([label,value]) => `<dl class="metric"><dt>${esc(label)}</dt><dd>${esc(value)}</dd></dl>`).join('')
  $('#storage-health').innerHTML = [['Domain','antigravity_orchestrator'],['版本','1'],['配额模式',data.settings?.quotaMode || 'disabled'],['Retention',`${data.settings?.retentionDays || 30} 天`]].map(([key,value]) => `<dt>${esc(key)}</dt><dd>${esc(value)}</dd>`).join('')
  $('#settings-list').innerHTML = Object.entries(data.settings || {}).map(([key,value]) => `<dt>${esc(key)}</dt><dd>${esc(Array.isArray(value) ? value.join(', ') : value)}</dd>`).join('')
  $('#recent-runs').innerHTML = runs.length ? runs.slice(0,6).map(runRow).join('') : `<p class="muted">输入 Owner Session 后查看归属运行。</p>`
  $('#account-table').innerHTML = accountTable(accounts)
  $('#runs-table').innerHTML = runsTable(runs)
}

function runRow(run) { return `<div class="run-row"><span class="state ${stateClass(run.status)}">${esc(run.status)}</span><div class="run-title"><strong>${esc(run.taskLabel || run.id)}</strong><small>${esc(run.id)} · ${esc(run.outcomeClass)}</small></div><small class="muted">${esc(run.eventSeq)} events</small></div>` }
function accountTable(accounts) {
  if (!accounts.length) return `<div class="empty"><p>暂无账号</p></div>`
  return `<table><thead><tr><th>标签</th><th>认证模式</th><th>健康维度</th><th>默认模型</th><th>状态</th></tr></thead><tbody>${accounts.map(account => `<tr><td><strong>${esc(account.label)}</strong><small class="muted">${esc(account.id)}</small></td><td>${esc(account.authMode)}</td><td>${Object.entries(account.health || {}).map(([key,value]) => `<span class="state ${stateClass(value)}">${esc(key)}: ${esc(value)}</span>`).join('<br>')}</td><td>${esc(account.defaultModel || 'CLI 默认')}</td><td>${account.credentialConfigured ? '凭据已配置' : '未配置'}</td></tr>`).join('')}</tbody></table>`
}
function runsTable(runs) {
  if (!state.owner) return `<div class="empty"><p>在上方填写 Owner Session 以加载归属运行。</p></div>`
  if (!runs.length) return `<div class="empty"><p>该 Owner 暂无运行。</p></div>`
  return `<table><thead><tr><th>状态</th><th>任务</th><th>账号</th><th>事件</th><th>开始</th><th>结果</th></tr></thead><tbody>${runs.map(run => `<tr><td class="state ${stateClass(run.status)}">${esc(run.status)}</td><td><strong>${esc(run.taskLabel || run.id)}</strong><small class="muted">${esc(run.id)}</small></td><td>${esc(run.accountId)}</td><td>${esc(run.eventSeq)}</td><td>${esc(run.startedAt)}</td><td>${esc(run.responsePreview || run.errorSummary || '—')}</td></tr>`).join('')}</tbody></table>`
}
function stateClass(value) { return ['completed','ok','verified'].includes(value) ? 'good' : ['failed','orphaned','degraded'].includes(value) ? 'bad' : ['running','starting','canceling','unknown'].includes(value) ? 'warn' : '' }

function show(view) {
  state.view = view
  document.querySelectorAll('.view').forEach(element => element.classList.toggle('is-active', element.id === view))
  document.querySelectorAll('.nav-item').forEach(element => element.classList.toggle('is-active', element.dataset.view === view))
  $('#page-title').textContent = ({ overview:'运行概览', accounts:'账号', runs:'运行', settings:'设置' })[view] || '控制面'
}

document.querySelectorAll('.nav-item').forEach(button => button.addEventListener('click', () => show(button.dataset.view)))
document.querySelectorAll('[data-view-link]').forEach(button => button.addEventListener('click', () => show(button.dataset.viewLink)))
$('#refresh').addEventListener('click', load)
$('#owner-session').addEventListener('change', event => { state.owner = event.target.value.trim(); localStorage.setItem('agy.ownerSessionId', state.owner); load() })
$('#admin-token').addEventListener('change', event => { state.adminToken = event.target.value; sessionStorage.setItem('agy.adminToken', state.adminToken); load() })
$('#run-form').addEventListener('submit', async event => {
  event.preventDefault()
  const form = new FormData(event.currentTarget)
  const feedback = $('#run-feedback')
  feedback.textContent = '提交中…'
  try {
    const result = await api('./api/runs', { method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({ task: form.get('task'), cwd: form.get('cwd') || undefined, background: form.get('background') !== 'false', ownerSessionId: state.owner }) })
    feedback.textContent = `已启动 ${result.runId || result.jobId || ''}`
    await load()
  } catch (error) { feedback.textContent = error.message }
})
load()
