const BASE = location.pathname.replace(/\/(?:index\.html)?$/, '') || location.pathname
const $ = selector => document.querySelector(selector)
const $$ = selector => [...document.querySelectorAll(selector)]
const app = {
  state: null,
  proxies: [],
  runs: [],
  logins: [],
  usage: null,
  view: 'overview',
  currentRunId: null,
  currentLoginId: null,
  runStream: null,
  runEventSeq: 0,
  loginStream: null,
}

const titles = { overview: '运行概览', accounts: '账号与鉴权', runs: '任务运行', settings: '调度设置', proxies: '代理 IP 管理' }

function token() { return sessionStorage.getItem('agy-admin-token') || '' }
function headers(extra = {}) { return { ...(token() ? { 'x-agy-admin-token': token() } : {}), ...extra } }

async function api(path, options = {}) {
  const init = { ...options, headers: headers(options.headers) }
  if (init.body && typeof init.body !== 'string') {
    init.body = JSON.stringify(init.body)
    init.headers['content-type'] = 'application/json'
  }
  const response = await fetch(`${BASE}${path}`, init)
  if (response.status === 401) {
    openTokenDialog()
    throw new Error('需要管理访问令牌')
  }
  const type = response.headers.get('content-type') || ''
  const data = type.includes('json') ? await response.json() : await response.text()
  if (!response.ok) throw new Error(data?.error || data || `HTTP ${response.status}`)
  return data
}

async function refreshAll(showToast = false) {
  try {
    const [state, runs, logins, proxies, usage] = await Promise.all([
      api('/api/state'), api('/api/runs'), api('/api/logins'), api('/api/proxies'), api('/api/usage?hours=24'),
    ])
    app.state = state
    app.runs = runs.runs || []
    app.logins = logins.logins || []
    app.proxies = proxies.proxies || state.proxyProfiles || []
    app.usage = usage
    renderAll()
    $('#runtimeStatus').classList.add('online')
    $('#runtimeStatus').innerHTML = '<span class="status-dot"></span><span>已连接</span>'
    if (showToast) toast('已刷新运行状态')
  } catch (error) {
    $('#runtimeStatus').classList.remove('online')
    $('#runtimeStatus').innerHTML = '<span class="status-dot"></span><span>连接失败</span>'
    if (!String(error.message).includes('令牌')) toast(error.message, 'error')
  }
}

function renderAll() {
  if (!app.state) return
  renderMetrics()
  renderAccountOptions()
  renderAccounts()
  renderRuns()
  renderRecentRuns()
  populateSettings()
  renderProxies()
}

function renderMetrics() {
  const accounts = app.state.accounts || []
  const active = app.runs.filter(run => ['starting', 'running', 'canceling'].includes(run.status)).length
  const needsAttention = accounts.filter(account => ['error', 'auth-required', 'quota-limited'].includes(account.health?.status)).length
  const usage = app.usage?.usage || {}
  const throughput = app.usage?.throughput || {}
  const cards = [
    ['可用账号', accounts.filter(item => item.enabled).length, `${accounts.length} 个账号配置`],
    ['活动运行', active, active ? '正在采集实时步骤' : '当前没有后台任务'],
    ['24h 总 Token', formatTokens(usage.totalTokens || 0), 'AGY total，不含 Cache Read'],
    ['24h 输出', formatTokens(usage.outputTokens || 0), `Thinking ${formatTokens(usage.thinkingTokens || 0)}`],
    ['平均输出 TPS', formatRate(throughput.outputTps), `${app.usage?.runs?.total || 0} 条有 usage 的运行`],
    ['需要处理', needsAttention, needsAttention ? '检查账号状态' : '所有账号状态正常'],
  ]
  $('#metrics').innerHTML = cards.map(([name, value, note]) => `<article class="metric"><p>${esc(name)}</p><strong>${esc(value)}</strong><span>${esc(note)}</span></article>`).join('')
}

function renderAccountOptions() {
  const accounts = (app.state.accounts || []).filter(item => item.enabled)
  const options = accounts.map(account => `<option value="${attr(account.id)}">${esc(account.label)} · ${esc(account.id)}</option>`).join('')
  for (const selector of ['#quickAccount', '#modalAccount', '#settingsDefaultAccount']) {
    const node = $(selector)
    const previous = node.value
    node.innerHTML = options
    if (accounts.some(item => item.id === previous)) node.value = previous
  }
  $('#settingsDefaultAccount').value = app.state.settings.defaultAccountId || accounts[0]?.id || ''
  const defaultProxy = $('#settingsDefaultProxyProfile')
  if (defaultProxy) {
    const previous = defaultProxy.value
    defaultProxy.innerHTML = `<option value="">不使用代理池默认</option>${app.proxies.filter(item => item.enabled).map(profile => `<option value="${attr(profile.id)}">${esc(profile.label)} · ${esc(profile.protocol)}://${esc(profile.host)}:${esc(profile.port)}</option>`).join('')}`
    defaultProxy.value = app.state.settings.defaultProxyProfileId || previous || ''
  }
  updateModelList('#quickAccount', '#quickModels')
  updateModelList('#modalAccount', '#modalModels')
  populateModelSelect('#quickModelSelect', app.state.accounts.find(item => item.id === $('#quickAccount').value)?.models || [], $('#quickModel').value)
  populateModelSelect('#modalModelSelect', app.state.accounts.find(item => item.id === $('#modalAccount').value)?.models || [], $('#modalModel').value)
  populateModelSelect('#settingsModelSelect', app.state.accounts.flatMap(item => item.models || []), app.state.settings.defaultModel || '')
}

function renderProxies() {
  const grid = $('#proxyGrid')
  if (!grid) return
  if (!app.proxies.length) {
    grid.innerHTML = '<div class="empty-state">尚未添加代理 IP</div>'
    return
  }
  grid.innerHTML = app.proxies.map(profile => `<article class="account-card" data-proxy="${attr(profile.id)}">
    <header><div><h3>${esc(profile.label)}</h3><div class="account-id">${esc(profile.protocol)}://${esc(profile.host)}:${esc(profile.port)}</div></div><span class="badge ${attr(profile.health?.status || 'unknown')}">${esc(profile.health?.status || 'unknown')}</span></header>
    <div class="account-meta">
      <div class="meta-line"><span>认证账号</span><b>${esc(profile.username || '无')}</b></div>
      <div class="meta-line"><span>凭据</span><b>${profile.passwordConfigured ? '已保存（不回显）' : '无密码'}</b></div>
      <div class="meta-line"><span>默认节点</span><b>${profile.isDefault ? '是' : '否'}</b></div>
      <div class="meta-line"><span>状态</span><b>${profile.enabled ? '启用' : '停用'}</b></div>
      <div class="meta-line"><span>检测结果</span><b>${esc(profile.health?.message || '尚未检测')}</b></div>
    </div>
    <div class="account-actions">
      <button class="secondary-button" data-proxy-action="edit">编辑</button>
      <button class="secondary-button" data-proxy-action="check">检测</button>
      <button class="primary-button" data-proxy-action="default" ${profile.isDefault ? 'disabled' : ''}>${profile.isDefault ? '当前默认' : '设为默认'}</button>
      <button class="danger-button" data-proxy-action="delete">删除</button>
    </div>
  </article>`).join('')
}

function updateModelList(accountSelector, datalistSelector) {
  const id = $(accountSelector)?.value
  const account = app.state?.accounts?.find(item => item.id === id)
  $(datalistSelector).innerHTML = (account?.models || []).map(model => `<option value="${attr(model)}"></option>`).join('')
}

function populateModelSelect(selector, models, selected = '') {
  const node = $(selector)
  if (!node) return
  const values = [...new Set((models || []).map(model => String(model).trim()).filter(Boolean))]
  const options = ['<option value="">留空使用账号/全局默认</option>', ...values.map(model => `<option value="${attr(model)}">${esc(model)}</option>`)]
  if (selected && !values.includes(selected)) options.push(`<option value="${attr(selected)}">${esc(selected)}（当前自定义）</option>`)
  node.innerHTML = options.join('')
  node.value = selected || ''
}

function syncModelInput(selectSelector, inputSelector) {
  const select = $(selectSelector)
  const input = $(inputSelector)
  if (select && input) input.value = select.value
}

function renderQuota(account) {
  const quota = account.quota
  if (!quota) return '<section class="quota-section"><div class="quota-heading"><span>模型剩余配额</span><b>尚未刷新</b></div><p class="quota-note">使用“刷新配额”读取官方 Cloud Code 配额。</p></section>'
  if (quota.status !== 'ready') {
    return `<section class="quota-section quota-error"><div class="quota-heading"><span>模型剩余配额</span><b>${esc(quota.status || 'error')}</b></div><p class="quota-note">${esc(quota.error || '配额暂时不可用')}${quota.fetchedAt ? ` · 上次成功 ${esc(relativeTime(quota.fetchedAt))}` : ''}</p></section>`
  }
  const models = (quota.models || []).filter(model => model.name).slice(0, 6)
  const rows = models.map(model => {
    const percentage = Number.isFinite(Number(model.remainingPercentage)) ? Math.max(0, Math.min(100, Math.round(Number(model.remainingPercentage)))) : null
    const label = percentage === null ? '—' : `${percentage}%`
    const reset = model.resetTime ? ` · ${formatResetTime(model.resetTime)}` : ''
    return `<div class="quota-row"><span title="${attr(model.name)}">${esc(model.displayName || model.name)}</span><div class="quota-track"><i class="quota-level-${meterLevel(percentage, 100)}"></i></div><b>${label}</b><small>${esc(reset)}</small></div>`
  }).join('')
  const extra = (quota.models || []).length > models.length ? ` · 另有 ${(quota.models || []).length - models.length} 个模型` : ''
  return `<section class="quota-section"><div class="quota-heading"><span>模型剩余配额</span><b>${esc(quota.subscriptionTier || '官方账户')}</b></div>${rows || '<p class="quota-note">官方接口没有返回带配额的模型。</p>'}<p class="quota-note">${quota.fetchedAt ? `刷新于 ${esc(relativeTime(quota.fetchedAt))}` : '已刷新'}${esc(extra)}</p></section>`
}

function formatResetTime(value) {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '重置时间未知' : `重置 ${date.toLocaleString()}`
}

function renderAccounts() {
  const grid = $('#accountGrid')
  const accounts = app.state.accounts || []
  if (!accounts.length) {
    grid.innerHTML = '<div class="empty-state">尚未配置账号</div>'
    return
  }
  grid.innerHTML = accounts.map(account => {
    const health = account.health?.status || 'unknown'
    return `<article class="account-card" data-account="${attr(account.id)}">
      <header><div><h3>${esc(account.label)}</h3><div class="account-id">${esc(account.id)}</div></div><span class="badge ${attr(health)}">${esc(health)}</span></header>
      <div class="account-meta">
        <div class="meta-line"><span>默认模型</span><b title="${attr(account.defaultModel || 'CLI default')}">${esc(account.defaultModel || 'CLI default')}</b></div>
        <div class="meta-line"><span>代理</span><b>${esc(account.proxyConfigured ? `${account.proxy}（${account.proxySource === 'pool' ? '代理池' : account.proxySource === 'global' ? '部署默认' : '账号直连'}）` : '未配置')}</b></div>
        <div class="meta-line"><span>登录方式</span><b>${esc(account.loginMethod === 'google-cloud-project' ? 'Google Cloud project' : 'Google OAuth')}</b></div>
        <div class="meta-line"><span>账号隔离</span><b>${esc(account.homeDir ? '独立 HOME' : '主机用户')}</b></div>
        <div class="meta-line"><span>活动任务</span><b>${esc(account.activeRuns || 0)}</b></div>
        <div class="meta-line"><span>模型目录</span><b>${esc((account.models || []).length)}</b></div>
        <div class="meta-line"><span>最近使用</span><b>${esc(relativeTime(account.lastUsedAt))}</b></div>
      </div>
      ${renderQuota(account)}
      <div class="account-actions">
        <button class="secondary-button" data-account-action="edit">编辑</button>
        <button class="secondary-button" data-account-action="probe">探测</button>
        <button class="secondary-button" data-account-action="quota">刷新配额</button>
        <button class="primary-button" data-account-action="login">浏览器登录</button>
        ${accounts.length > 1 ? '<button class="danger-button" data-account-action="delete">删除</button>' : ''}
      </div>
    </article>`
  }).join('')
}

function filteredRuns() {
  const query = ($('#runSearch')?.value || '').toLowerCase().trim()
  const status = $('#runStatusFilter')?.value || ''
  return app.runs.filter(run => {
    if (status && (run.outcomeClass || run.status) !== status) return false
    if (!query) return true
    return [run.id, run.accountLabel, run.accountId, run.model, run.status, run.responsePreview, run.jobId, run.conversationId, run.ownerSessionId].join(' ').toLowerCase().includes(query)
  })
}

function renderRuns() {
  const body = $('#runsTable')
  const runs = filteredRuns()
  if (!runs.length) {
    body.innerHTML = '<tr><td colspan="6" class="empty-state">没有匹配的运行</td></tr>'
    return
  }
  body.innerHTML = runs.map(run => `<tr>
    <td><span class="badge ${attr(run.outcomeClass || run.status)}">${esc(run.outcomeClass || run.status)}</span>${run.status === 'orphaned' ? '<small class="run-warning">orphaned</small>' : ''}</td>
    <td><strong>${esc(shortId(run.id))}</strong><small>${esc(run.source || 'tool')} ${run.jobId ? `· job ${esc(shortId(run.jobId))}` : ''} ${run.conversationId ? `· conv ${esc(shortId(run.conversationId))}` : ''}</small></td>
    <td><strong>${esc(run.accountLabel || run.accountId)}</strong><small>${esc(run.model || 'CLI default')} ${run.effort ? `· ${esc(run.effort)}` : ''}</small></td>
    <td><strong>${esc(run.toolStepCount || 0)} tools · ${esc(run.metrics?.calls?.model || 0)} model</strong><small>${esc(formatTokens(run.metrics?.usage?.outputTokens || 0))} out · ${esc(formatRate(run.metrics?.throughput?.outputTps))}${run.partialOutputAvailable ? ' · output available' : ''}</small></td>
    <td><strong>${esc(relativeTime(run.startedAt))}</strong><small>${esc(formatDate(run.startedAt))}${run.lastEventAt ? ` · last ${esc(relativeTime(run.lastEventAt))}` : ''}</small></td>
    <td><button class="secondary-button table-action" data-run-id="${attr(run.id)}">查看</button></td>
  </tr>`).join('')
}

function renderRecentRuns() {
  const node = $('#recentRuns')
  const runs = app.runs.slice(0, 6)
  if (!runs.length) {
    node.className = 'run-list empty-state'
    node.textContent = '暂无运行'
    return
  }
  node.className = 'run-list'
  node.innerHTML = runs.map(run => `<button class="run-item text-button" data-run-id="${attr(run.id)}"><span class="badge ${attr(run.status)}">${esc(run.status)}</span><span><strong>${esc(run.responsePreview || run.error || shortId(run.id))}</strong><small>${esc(run.accountLabel || run.accountId)} · ${esc(run.model || 'CLI default')}</small></span><small>${esc(relativeTime(run.startedAt))}</small></button>`).join('')
}

function populateSettings() {
  const form = $('#settingsForm')
  const settings = app.state.settings || {}
  for (const [key, value] of Object.entries(settings)) {
    const field = form.elements.namedItem(key)
    if (!field) continue
    if (field.type === 'checkbox') field.checked = Boolean(value)
    else field.value = value ?? ''
  }
  populateModelSelect('#settingsModelSelect', app.state.accounts.flatMap(item => item.models || []), settings.defaultModel || '')
}

function switchView(view) {
  app.view = view
  $$('.nav-item').forEach(item => item.classList.toggle('is-active', item.dataset.view === view))
  $$('.view').forEach(item => item.classList.remove('is-active'))
  $(`#${view}View`).classList.add('is-active')
  $('#pageTitle').textContent = titles[view]
  $('#eyebrow').textContent = view === 'accounts' ? 'AUTH & PROFILES' : view === 'runs' ? 'OBSERVABILITY' : view === 'settings' ? 'POLICY' : view === 'proxies' ? 'PROXY POOL' : 'CONTROL PLANE'
}

function openAccountDialog(account) {
  const form = $('#accountForm')
  form.reset()
  form.elements.enabled.checked = true
  form.elements.command.value = 'agy'
  form.elements.loginArgs.value = '[]'
  form.elements.commandArgs.value = '[]'
  form.elements.runArgs.value = '[]'
  form.elements.proxyMode.value = account?.proxyMode || 'inherit'
  populateProxyProfileSelect(account?.proxyProfileId || app.state.settings.defaultProxyProfileId || '')
  form.elements.proxyProtocol.value = account?.proxyDetails?.protocol || 'socks5'
  form.elements.proxyHost.value = account?.proxyDetails?.host || ''
  form.elements.proxyPort.value = account?.proxyDetails?.port || ''
  form.elements.proxyUsername.value = account?.proxyDetails?.username || ''
  form.elements.proxyPassword.value = ''
  populateModelSelect('#accountDefaultModelSelect', account?.models || [], account?.defaultModel || '')
  if (account) {
    $('#accountDialogTitle').textContent = `编辑 ${account.label}`
    form.elements.id.value = account.id
    form.elements.newId.value = account.id
    form.elements.newId.disabled = true
    form.elements.label.value = account.label
    form.elements.command.value = account.command || 'agy'
    form.elements.homeDir.value = account.homeDir || ''
    form.elements.defaultModel.value = account.defaultModel || ''
    form.elements.defaultEffort.value = account.defaultEffort || ''
    form.elements.defaultAgent.value = account.defaultAgent || ''
    form.elements.loginMethod.value = account.loginMethod || 'google-oauth'
    form.elements.loginArgs.value = JSON.stringify(account.loginArgs || [])
    form.elements.commandArgs.value = JSON.stringify(account.commandArgs || [])
    form.elements.runArgs.value = JSON.stringify(account.runArgs || [])
    form.elements.env.value = ''
    form.elements.enabled.checked = account.enabled !== false
  } else {
    $('#accountDialogTitle').textContent = '添加账号'
    form.elements.id.value = ''
    form.elements.newId.disabled = false
    form.elements.defaultModel.value = ''
    form.elements.proxyMode.value = 'inherit'
    form.elements.proxyProtocol.value = 'socks5'
    form.elements.proxyHost.value = ''
    form.elements.proxyPort.value = ''
    form.elements.proxyUsername.value = ''
    form.elements.proxyPassword.value = ''
  }
  toggleDirectProxyFields()
  $('#accountDialog').showModal()
}

async function saveAccount(event) {
  event.preventDefault()
  const form = event.currentTarget
  try {
    const existingId = form.elements.id.value
    const body = {
      id: form.elements.newId.value || undefined,
      label: form.elements.label.value,
      command: form.elements.command.value,
      homeDir: form.elements.homeDir.value,
      defaultModel: form.elements.defaultModel.value,
      defaultEffort: form.elements.defaultEffort.value,
      defaultAgent: form.elements.defaultAgent.value,
      loginMethod: form.elements.loginMethod.value,
      commandArgs: parseJson(form.elements.commandArgs.value, []),
      loginArgs: parseJson(form.elements.loginArgs.value, []),
      runArgs: parseJson(form.elements.runArgs.value, []),
      enabled: form.elements.enabled.checked,
      proxyMode: form.elements.proxyMode.value,
      proxyProfileId: form.elements.proxyProfileId.value,
    }
    if (body.proxyMode === 'direct') {
      const protocol = form.elements.proxyProtocol.value
      const host = form.elements.proxyHost.value.trim()
      const port = form.elements.proxyPort.value.trim()
      const username = form.elements.proxyUsername.value.trim()
      const password = form.elements.proxyPassword.value
      if (!host || !/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
        throw new Error('直连代理需要有效的主机和端口')
      }
      if (password || !existingId || !app.state.accounts.find(item => item.id === existingId)?.proxyDetails?.passwordConfigured) {
        body.proxy = buildProxyUrl(protocol, host, port, username, password)
      } else if (host !== app.state.accounts.find(item => item.id === existingId)?.proxyDetails?.host || port !== app.state.accounts.find(item => item.id === existingId)?.proxyDetails?.port) {
        throw new Error('修改代理主机或端口时必须重新填写代理密码')
      }
    } else {
      body.proxy = ''
    }
    const env = form.elements.env.value.trim()
    if (env) body.env = parseJson(env, {})
    await api(existingId ? `/api/accounts/${encodeURIComponent(existingId)}` : '/api/accounts', { method: existingId ? 'PUT' : 'POST', body })
    $('#accountDialog').close()
    toast(existingId ? '账号已更新' : '账号已创建')
    await refreshAll()
  } catch (error) { toast(error.message, 'error') }
}

function buildProxyUrl(protocol, host, port, username, password) {
  const auth = username ? `${encodeURIComponent(username)}:${encodeURIComponent(password)}@` : ''
  return `${protocol}://${auth}${host}:${port}`
}

function toggleDirectProxyFields() {
  const direct = $('#accountProxyMode')?.value === 'direct'
  const pool = $('#accountProxyMode')?.value === 'pool'
  $('#directProxyFields')?.classList.toggle('is-disabled', !direct)
  $('#directProxyFields')?.querySelectorAll('input, select').forEach(field => { field.disabled = !direct })
  $('#poolProxyFields')?.classList.toggle('is-disabled', !pool)
  $('#poolProxyFields')?.querySelectorAll('input, select').forEach(field => { field.disabled = !pool })
}

function populateProxyProfileSelect(selected = '') {
  const node = $('#accountProxyProfile')
  if (!node) return
  node.innerHTML = `<option value="">选择代理池节点</option>${app.proxies.filter(profile => profile.enabled).map(profile => `<option value="${attr(profile.id)}">${esc(profile.label)} · ${esc(profile.protocol)}://${esc(profile.host)}:${esc(profile.port)}</option>`).join('')}`
  node.value = selected || ''
}

async function handleAccountAction(button) {
  const card = button.closest('[data-account]')
  const id = card.dataset.account
  const account = app.state.accounts.find(item => item.id === id)
  const action = button.dataset.accountAction
  try {
    if (action === 'edit') return openAccountDialog(account)
    if (action === 'probe') {
      button.disabled = true
      button.textContent = '探测中…'
      await api(`/api/accounts/${encodeURIComponent(id)}/probe`, { method: 'POST' })
      toast('CLI、鉴权和模型目录探测完成')
      await refreshAll()
    }
    if (action === 'quota') {
      button.disabled = true
      button.textContent = '刷新中…'
      const result = await api(`/api/accounts/${encodeURIComponent(id)}/quota`, { method: 'POST' })
      if (result.quota?.status === 'ready') toast('官方模型配额已刷新')
      else toast(result.quota?.error || '官方模型配额暂不可用', 'error')
      await refreshAll()
    }
    if (action === 'login') await startLogin(id)
    if (action === 'delete' && confirm(`删除账号配置 ${account.label}？不会删除 agy 自己保存的登录凭据。`)) {
      await api(`/api/accounts/${encodeURIComponent(id)}`, { method: 'DELETE' })
      toast('账号配置已删除')
      await refreshAll()
    }
  } catch (error) { toast(error.message, 'error') }
  finally {
    button.disabled = false
    if (action === 'probe') button.textContent = '探测'
    if (action === 'quota') button.textContent = '刷新配额'
  }
}

function openProxyDialog(profile) {
  const form = $('#proxyForm')
  form.reset()
  form.elements.enabled.checked = true
  if (profile) {
    $('#proxyDialogTitle').textContent = `编辑 ${profile.label}`
    form.elements.id.value = profile.id
    form.elements.label.value = profile.label
    form.elements.protocol.value = profile.protocol
    form.elements.host.value = profile.host
    form.elements.port.value = profile.port
    form.elements.username.value = profile.username || ''
    form.elements.password.value = ''
    form.elements.enabled.checked = profile.enabled !== false
  } else {
    $('#proxyDialogTitle').textContent = '添加代理 IP'
    form.elements.id.value = ''
  }
  $('#proxyDialog').showModal()
}

async function saveProxy(event) {
  event.preventDefault()
  const form = event.currentTarget
  const id = form.elements.id.value
  const body = {
    id: form.elements.id.value || undefined,
    label: form.elements.label.value,
    protocol: form.elements.protocol.value,
    host: form.elements.host.value,
    port: form.elements.port.value,
    username: form.elements.username.value,
    enabled: form.elements.enabled.checked,
  }
  if (form.elements.password.value) body.password = form.elements.password.value
  try {
    await api(id ? `/api/proxies/${encodeURIComponent(id)}` : '/api/proxies', { method: id ? 'PUT' : 'POST', body })
    $('#proxyDialog').close()
    toast(id ? '代理节点已更新' : '代理节点已加入代理池')
    await refreshAll()
  } catch (error) { toast(error.message, 'error') }
}

async function handleProxyAction(button) {
  const card = button.closest('[data-proxy]')
  const id = card.dataset.proxy
  const profile = app.proxies.find(item => item.id === id)
  const action = button.dataset.proxyAction
  try {
    if (action === 'edit') return openProxyDialog(profile)
    if (action === 'check') {
      button.disabled = true
      button.textContent = '检测中…'
      const result = await api(`/api/proxies/${encodeURIComponent(id)}/check`, { method: 'POST' })
      toast(`${profile.label}: ${result.profile.health.message}`)
      await refreshAll()
    }
    if (action === 'default') {
      await api('/api/settings', { method: 'PUT', body: { defaultProxyProfileId: id } })
      toast('已设为代理池默认节点')
      await refreshAll()
    }
    if (action === 'delete' && confirm(`删除代理节点 ${profile.label}？使用它的账号将无法继续使用该节点。`)) {
      await api(`/api/proxies/${encodeURIComponent(id)}`, { method: 'DELETE' })
      toast('代理节点已删除')
      await refreshAll()
    }
  } catch (error) { toast(error.message, 'error') }
  finally { button.disabled = false; if (action === 'check') button.textContent = '检测' }
}

async function startLogin(accountId) {
  try {
    const data = await api(`/api/accounts/${encodeURIComponent(accountId)}/login`, { method: 'POST' })
    app.currentLoginId = data.login.id
    $('#loginTitle').textContent = `登录 · ${data.login.accountLabel}`
    $('#loginStatus').textContent = data.login.status
    $('#loginStatus').className = `badge ${data.login.status}`
    $('#loginTerminal').textContent = data.login.output || '正在启动官方 agy 认证流程…'
    renderAuthLinks(data.login.authorizationUrls || [])
    renderLoginFlow(data.login)
    $('#loginCodeInput').value = ''
    $('#loginDialog').showModal()
    $('#loginCodeInput').focus()
    streamLogin(data.login.id)
  } catch (error) { toast(error.message, 'error') }
}

function streamLogin(id) {
  app.loginStream?.abort()
  app.loginStream = streamSse(`/api/logins/${encodeURIComponent(id)}/events`, event => {
    if (event.kind === 'snapshot') {
      $('#loginTerminal').textContent = event.login.output || ''
      renderAuthLinks(event.login.authorizationUrls || [])
      setLoginStatus(event.login.status)
      renderLoginFlow(event.login)
    } else if (event.kind === 'output') {
      const terminal = $('#loginTerminal')
      terminal.textContent += event.text
      if (terminal.textContent.length > 100000) terminal.textContent = terminal.textContent.slice(-100000)
      terminal.scrollTop = terminal.scrollHeight
      renderAuthLinks(extractUrls(terminal.textContent))
      renderLoginFlow({ status: event.status, authStage: event.authStage, codeSubmitted: event.codeSubmitted })
    } else if (event.kind === 'auth') {
      setLoginStatus(event.status || 'running')
      renderLoginFlow(event)
    } else if (event.status) {
      setLoginStatus(event.status)
      renderLoginFlow(event)
      if (event.status === 'completed') {
        void refreshAll()
        setTimeout(() => { if ($('#loginDialog').open) $('#loginDialog').close() }, 1200)
      }
    }
  })
}

function setLoginStatus(status) {
  $('#loginStatus').textContent = status
  $('#loginStatus').className = `badge ${status}`
}

function renderAuthLinks(urls) {
  const links = urls.filter(url => /^https?:\/\//.test(url))
  $('#authLinks').innerHTML = links.map((url, index) => `<a class="auth-link" href="${attr(url)}" target="_blank" rel="noopener noreferrer">打开授权链接 ${index + 1}</a>`).join('')
}

function renderLoginFlow(login = {}) {
  const stage = login.authStage || (login.codeSubmitted ? 'finishing' : 'starting')
  const completed = login.status === 'completed' || stage === 'completed'
  const stageIndex = completed ? 6 : stage === 'workspace-trust' || stage === 'terms' || stage === 'theme' ? 5 : stage === 'finishing' ? 4 : stage === 'authorization' ? 3 : stage === 'cloud-project' ? 2 : stage === 'starting' ? 1 : 2
  $$('#loginSteps [data-login-step]').forEach((node, index) => {
    node.classList.toggle('is-done', index < stageIndex)
    node.classList.toggle('is-current', index === Math.min(stageIndex, 4))
  })
  $('#loginHint').textContent = completed
    ? '登录完成，账号目录正在自动探测。'
    : ['workspace-trust', 'terms', 'theme'].includes(stage)
      ? '官方 CLI 正在完成首次启动确认，页面会自动确认默认安全选项。'
      : stage === 'authorization'
      ? '请打开授权链接完成 Google 登录；浏览器返回授权码后，直接粘贴到下方输入框。'
      : '页面会自动选择官方登录方式。授权码只会转发给当前 agy 登录进程，不会写入插件状态。'
}

function looksLikeAuthorizationInput(value) {
  const text = String(value || '').trim()
  return /^https?:\/\//i.test(text) || /^code=/i.test(text) || text.length >= 24
}

async function submitLoginCode() {
  if (!app.currentLoginId) return
  const input = $('#loginCodeInput')
  const value = input.value.trim()
  if (!value) return
  try {
    const data = await api(`/api/logins/${encodeURIComponent(app.currentLoginId)}/callback`, { method: 'POST', body: { value } })
    input.value = ''
    renderLoginFlow(data.login)
    toast('授权码已自动提交给官方 agy')
  } catch (error) { toast(error.message, 'error') }
}

async function submitRun(form) {
  const data = new FormData(form)
  const body = {
    task: data.get('task'),
    accountId: data.get('accountId') || undefined,
    model: data.get('model') || undefined,
    effort: data.get('effort') || undefined,
    agent: data.get('agent') || undefined,
    cwd: data.get('cwd') || undefined,
    conversationId: data.get('conversationId') || undefined,
    supervision: 'off',
  }
  const result = await api('/api/runs', { method: 'POST', body })
  toast(`任务已启动：${shortId(result.run.id)}`)
  form.reset()
  if ($('#runDialog').open) $('#runDialog').close()
  await refreshAll()
  openRunDetail(result.run.id)
}

async function openRunDetail(id) {
  try {
    app.currentRunId = id
    const data = await api(`/api/runs/${encodeURIComponent(id)}`)
    renderRunDetailSummary(data.run)
    $('#runTimeline').innerHTML = ''
    $('#runDetailTitle').textContent = `运行 ${shortId(id)}`
    $('#runDetailDialog').showModal()
    await loadRunLogs()
    streamRun(id)
  } catch (error) { toast(error.message, 'error') }
}

function renderRunDetailSummary(run) {
  const permission = run.permission || {}
  $('#runDetailSummary').innerHTML = [
    ['状态', `<span class="badge ${attr(run.outcomeClass || run.status)}">${esc(run.outcomeClass || run.status)}</span>${run.status === 'failed' && run.partialOutputAvailable ? '<small class="run-warning">failed-with-output / output available</small>' : ''}`],
    ['账号', esc(run.accountLabel || run.accountId)],
    ['模型', esc(run.model || 'CLI default')],
    ['进度', `${esc(run.toolStepCount || 0)} tools / ${esc(run.stepCount || 0)} steps`],
    ['Job', esc(run.jobId || '未挂载')],
    ['Conversation', esc(run.conversationId || '未返回')],
    ['Owner Session', esc(run.ownerSessionId ? shortId(run.ownerSessionId) : '未绑定')],
    ['权限快照', esc(`${permission.source || 'legacy-unknown'} · ${permission.dshSandboxMode || 'unknown'}${permission.agyPermissionMode ? ` · AGY ${permission.agyPermissionMode}` : ''}`)],
    ['事件', `#${esc(run.eventSeq || 0)} · ${run.lastEventAt ? esc(relativeTime(run.lastEventAt)) : '暂无'}`],
  ].map(([label, value]) => `<div class="detail-stat"><span>${label}</span><strong>${value}</strong></div>`).join('')
  renderRunMetrics(run.metrics)
  $('#cancelRunButton').disabled = !['starting', 'running', 'canceling'].includes(run.status)
}

function renderRunMetrics(metrics) {
  const node = $('#runMetrics')
  if (!metrics?.usage || metrics.accuracy?.tokens !== 'agy-reported') {
    node.innerHTML = '<div class="metrics-empty">等待 AGY 返回模型 usage 数据。</div>'
    return
  }
  const usage = metrics.usage
  const timing = metrics.timing || {}
  const throughput = metrics.throughput || {}
  const calls = metrics.calls || {}
  const stats = [
    ['输入', formatTokens(usage.inputTokens), 'AGY reported', ''],
    ['输出', formatTokens(usage.outputTokens), `非 Thinking ${formatTokens(usage.nonThinkingOutputTokens)}`, 'is-primary'],
    ['Thinking', formatTokens(usage.thinkingTokens), '包含于输出', ''],
    ['Cache Read', formatTokens(usage.cacheReadTokens), '不计入 total', ''],
    ['输出 TPS', formatRate(throughput.outputTps), 'AGY 响应耗时推导', 'is-primary'],
    ['端到端吞吐', formatRate(throughput.wallOutputTps), '插件 wall time', ''],
  ]
  const series = (metrics.series || []).slice(-24)
  const maxTps = Math.max(1, ...series.map(call => Number(call.outputTps) || 0))
  node.innerHTML = `<div class="usage-grid">${stats.map(([label, value, note, className]) => `<div class="usage-stat ${className}"><span>${esc(label)}</span><strong>${esc(value)}</strong><small>${esc(note)}</small></div>`).join('')}</div>
    <div class="usage-meta"><span>模型响应 ${esc(calls.model || 0)} 次</span><span>模型活跃 ${esc(formatDuration(timing.modelActiveMs))}</span><span>AGY 总时长 ${esc(formatDuration(timing.agyMs))}</span><span>P50 ${esc(formatRate(throughput.perCallP50))}</span><span>P90 ${esc(formatRate(throughput.perCallP90))}</span><span>对账 ${esc(metrics.reconciliation?.status || 'pending')}</span></div>
    ${series.length ? `<div class="usage-series" aria-label="最近模型调用 TPS">${series.map(call => `<i class="usage-call usage-level-${meterLevel(call.outputTps, maxTps)}" title="step ${attr(call.stepIndex)} · ${attr(formatRate(call.outputTps))} · 输出 ${attr(formatTokens(call.outputTokens))}"></i>`).join('')}</div>` : ''}`
}

async function loadRunLogs() {
  if (!app.currentRunId) return
  try {
    const include = $('#showToolPayloads').checked
    const logs = await api(`/api/runs/${encodeURIComponent(app.currentRunId)}/logs?limit=150&includeToolPayloads=${include}`)
    renderTimeline(logs.events || [])
    renderRunDetailSummary(logs.run)
    app.runEventSeq = Number(logs.run?.eventSeq || app.runEventSeq || 0)
  } catch (error) { toast(error.message, 'error') }
}

function formatEventPayload(event) {
  if (event.kind === 'tool_call' || event.kind === 'tool_return') {
    return `<details class="event-details"><summary>Payload</summary><pre>${esc(JSON.stringify(event, null, 2))}</pre></details>`
  }
  return `<pre>${esc(JSON.stringify(event, null, 2))}</pre>`
}

function renderTimeline(events) {
  const timeline = $('#runTimeline')
  if (!events.length) {
    timeline.innerHTML = '<div class="empty-state">等待 AGY 输出…</div>'
    return
  }
  timeline.innerHTML = events.map(event => `<article class="timeline-event" data-kind="${attr(event.kind || 'unknown')}"><header><span>${esc(event.kind || event.event?.event || 'event')}</span><span>${esc(relativeTime(event.time))}</span></header>${formatEventPayload(event)}</article>`).join('')
  timeline.scrollTop = timeline.scrollHeight
}

function streamRun(id) {
  app.runStream?.abort()
  app.runStream = streamSse(`/api/runs/${encodeURIComponent(id)}/events?since_event=${app.runEventSeq}`, event => {
    if (event.kind === 'connected') return
    if (Number.isSafeInteger(event.seq)) app.runEventSeq = Math.max(app.runEventSeq, event.seq)
    if (event.kind === 'lifecycle' && event.summary) renderRunDetailSummary(event.summary)
    if (event.kind === 'metrics') { renderRunMetrics(event.metrics); return }
    const node = document.createElement('article')
    node.className = 'timeline-event'
    node.dataset.kind = event.kind || 'unknown'
    node.innerHTML = `<header><span>${esc(event.kind || 'event')}</span><span>${esc(relativeTime(event.time))}</span></header>${formatEventPayload(event)}`
    const timeline = $('#runTimeline')
    if (timeline.querySelector('.empty-state')) timeline.innerHTML = ''
    timeline.append(node)
    while (timeline.children.length > 250) timeline.firstElementChild.remove()
    timeline.scrollTop = timeline.scrollHeight
    if (event.kind === 'lifecycle' && ['completed', 'failed', 'canceled'].includes(event.status)) refreshAll()
  })
}

function streamSse(path, onEvent) {
  const controller = new AbortController()
  ;(async () => {
    try {
      const response = await fetch(`${BASE}${path}`, { headers: headers(), signal: controller.signal })
      if (!response.ok) throw new Error(`SSE HTTP ${response.status}`)
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        const frames = buffer.split('\n\n')
        buffer = frames.pop() || ''
        for (const frame of frames) {
          const data = frame.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trim()).join('\n')
          if (!data) continue
          try { onEvent(JSON.parse(data)) } catch {}
        }
      }
    } catch (error) {
      if (error.name !== 'AbortError') console.warn(error)
    }
  })()
  return controller
}

async function saveSettings(event) {
  event.preventDefault()
  const form = event.currentTarget
  const body = {}
  for (const element of form.elements) {
    if (!element.name) continue
    body[element.name] = element.type === 'checkbox' ? element.checked : element.type === 'number' ? Number(element.value) : element.value
  }
  try {
    await api('/api/settings', { method: 'PUT', body })
    toast('调度设置已保存')
    await refreshAll()
  } catch (error) { toast(error.message, 'error') }
}

async function exportCurrentRun() {
  if (!app.currentRunId) return
  if (!confirm('全量日志可能包含 Prompt、源码、命令、路径、工具输出和敏感信息。仍然导出？')) return
  try {
    const response = await fetch(`${BASE}/api/runs/${encodeURIComponent(app.currentRunId)}/export`, { headers: headers() })
    if (!response.ok) throw new Error((await response.json()).error || `HTTP ${response.status}`)
    const blob = await response.blob()
    const href = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = href
    anchor.download = `antigravity-run-${app.currentRunId}.zip`
    anchor.click()
    setTimeout(() => URL.revokeObjectURL(href), 10_000)
    toast('全量日志包已导出')
  } catch (error) { toast(error.message, 'error') }
}

function openTokenDialog() {
  $('#tokenForm').elements.token.value = token()
  if (!$('#tokenDialog').open) $('#tokenDialog').showModal()
}

function toast(message, type = '') {
  const node = document.createElement('div')
  node.className = `toast ${type}`
  node.textContent = message
  $('#toastStack').append(node)
  setTimeout(() => node.remove(), 4200)
}

function parseJson(value, fallback) {
  const text = String(value || '').trim()
  return text ? JSON.parse(text) : fallback
}

function shortId(value) { return String(value || '').slice(0, 8) }
function formatDate(value) { return value ? new Date(value).toLocaleString() : '—' }
function formatTokens(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) return '—'
  return new Intl.NumberFormat('zh-CN', { notation: number >= 10000 ? 'compact' : 'standard', maximumFractionDigits: 1 }).format(number)
}
function formatRate(value) { return Number.isFinite(Number(value)) ? `${Number(value).toFixed(2)} tok/s` : '—' }
function meterLevel(value, max) {
  const current = Number(value)
  const ceiling = Number(max)
  if (!Number.isFinite(current) || !Number.isFinite(ceiling) || current <= 0 || ceiling <= 0) return 0
  return Math.max(1, Math.min(10, Math.ceil(current / ceiling * 10)))
}
function formatDuration(value) {
  const ms = Number(value)
  if (!Number.isFinite(ms)) return '—'
  if (ms < 1000) return `${Math.round(ms)} ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`
  return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`
}
function relativeTime(value) {
  if (!value) return '刚刚'
  const ms = Date.now() - new Date(value).getTime()
  if (ms < 60_000) return `${Math.max(0, Math.floor(ms / 1000))} 秒前`
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)} 分钟前`
  if (ms < 86_400_000) return `${Math.floor(ms / 3_600_000)} 小时前`
  return `${Math.floor(ms / 86_400_000)} 天前`
}
function extractUrls(text) {
  const lines = String(text || '').split(/\r?\n/)
  const urls = new Set()
  for (let index = 0; index < lines.length; index += 1) {
    const start = lines[index].search(/https?:\/\//i)
    if (start === -1) continue
    let candidate = lines[index].slice(start).trim()
    for (let next = index + 1; next < lines.length; next += 1) {
      const fragment = lines[next].trim()
      if (!fragment || !/^[A-Za-z0-9:/?&=#._%+\-~]+$/.test(fragment)) break
      candidate += fragment
    }
    const match = /^(https?:\/\/[^<>"']+)/i.exec(candidate)
    if (match) urls.add(match[1].replace(/[),.;]+$/, ''))
  }
  return [...urls]
}
function esc(value) { return String(value ?? '').replace(/[&<>'"]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' })[char]) }
function attr(value) { return esc(value) }

$('#nav').addEventListener('click', event => {
  const button = event.target.closest('[data-view]')
  if (button) switchView(button.dataset.view)
})
document.addEventListener('click', event => {
  const goto = event.target.closest('[data-goto]')
  if (goto) switchView(goto.dataset.goto)
  const open = event.target.closest('[data-open-run], [data-open-run="true"]')
  if (open) $('#runDialog').showModal()
  const run = event.target.closest('[data-run-id]')
  if (run) openRunDetail(run.dataset.runId)
  const action = event.target.closest('[data-account-action]')
  if (action) handleAccountAction(action)
  const proxyAction = event.target.closest('[data-proxy-action]')
  if (proxyAction) handleProxyAction(proxyAction)
  const close = event.target.closest('[data-close-dialog]')
  if (close) close.closest('dialog')?.close()
})
$('#refreshButton').addEventListener('click', () => refreshAll(true))
$('#newRunButton').addEventListener('click', () => $('#runDialog').showModal())
$('#addAccountButton').addEventListener('click', () => openAccountDialog())
$('#accountForm').addEventListener('submit', saveAccount)
$('#accountProxyMode').addEventListener('change', toggleDirectProxyFields)
$('#addProxyButton').addEventListener('click', () => openProxyDialog())
$('#proxyForm').addEventListener('submit', saveProxy)
$('#quickRunForm').addEventListener('submit', async event => { event.preventDefault(); try { await submitRun(event.currentTarget) } catch (error) { toast(error.message, 'error') } })
$('#runForm').addEventListener('submit', async event => { event.preventDefault(); try { await submitRun(event.currentTarget) } catch (error) { toast(error.message, 'error') } })
$('#settingsForm').addEventListener('submit', saveSettings)
$('#quickAccount').addEventListener('change', () => {
  updateModelList('#quickAccount', '#quickModels')
  populateModelSelect('#quickModelSelect', app.state.accounts.find(item => item.id === $('#quickAccount').value)?.models || [], '')
})
$('#modalAccount').addEventListener('change', () => {
  updateModelList('#modalAccount', '#modalModels')
  populateModelSelect('#modalModelSelect', app.state.accounts.find(item => item.id === $('#modalAccount').value)?.models || [], '')
})
$('#quickModelSelect').addEventListener('change', () => syncModelInput('#quickModelSelect', '#quickModel'))
$('#modalModelSelect').addEventListener('change', () => syncModelInput('#modalModelSelect', '#modalModel'))
$('#settingsModelSelect').addEventListener('change', () => syncModelInput('#settingsModelSelect', '#settingsDefaultModel'))
$('#accountDefaultModelSelect').addEventListener('change', () => syncModelInput('#accountDefaultModelSelect', '#accountDefaultModel'))
$('#runSearch').addEventListener('input', renderRuns)
$('#runStatusFilter').addEventListener('change', renderRuns)
$('#closeLoginButton').addEventListener('click', () => $('#loginDialog').close())
$('#stopLoginButton').addEventListener('click', async () => { if (app.currentLoginId) { try { await api(`/api/logins/${encodeURIComponent(app.currentLoginId)}/stop`, { method: 'POST' }) } catch (error) { toast(error.message, 'error') } } })
$('#loginInputForm').addEventListener('submit', async event => {
  event.preventDefault()
  await submitLoginCode()
})
$('#loginCodeInput').addEventListener('paste', () => {
  setTimeout(() => {
    if (looksLikeAuthorizationInput($('#loginCodeInput').value)) void submitLoginCode()
  }, 0)
})
$('#closeRunDetail').addEventListener('click', () => $('#runDetailDialog').close())
$('#cancelRunButton').addEventListener('click', async () => { if (app.currentRunId && confirm('确定取消该 Antigravity 运行？')) { try { await api(`/api/runs/${encodeURIComponent(app.currentRunId)}/cancel`, { method: 'POST' }); await refreshAll(); await loadRunLogs() } catch (error) { toast(error.message, 'error') } } })
$('#exportRunButton').addEventListener('click', exportCurrentRun)
$('#showToolPayloads').addEventListener('change', loadRunLogs)
$('#tokenButton').addEventListener('click', openTokenDialog)
$('#tokenForm').addEventListener('submit', event => { event.preventDefault(); sessionStorage.setItem('agy-admin-token', event.currentTarget.elements.token.value); $('#tokenDialog').close(); refreshAll(true) })
$('#clearTokenButton').addEventListener('click', () => { sessionStorage.removeItem('agy-admin-token'); $('#tokenForm').elements.token.value = ''; toast('令牌已清除') })
for (const dialog of $$('dialog')) dialog.addEventListener('click', event => { if (event.target === dialog) dialog.close() })
document.addEventListener('keydown', event => {
  if (/^[1-5]$/.test(event.key) && !['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName)) switchView(['overview', 'accounts', 'runs', 'settings', 'proxies'][Number(event.key) - 1])
})
window.addEventListener('hashchange', () => {
  const match = /run=([^&]+)/.exec(location.hash)
  if (match) openRunDetail(decodeURIComponent(match[1]))
})

refreshAll()
setInterval(() => refreshAll(false), 12_000)
const initialRun = /run=([^&]+)/.exec(location.hash)
if (initialRun) setTimeout(() => openRunDetail(decodeURIComponent(initialRun[1])), 300)

const themeToggle = $('#themeToggle')
if (themeToggle) {
  const currentTheme = localStorage.getItem('agy-theme')
  if (currentTheme) {
    document.documentElement.dataset.theme = currentTheme
  }
  themeToggle.addEventListener('click', () => {
    const isDark = document.documentElement.dataset.theme === 'dark' || (!document.documentElement.dataset.theme && window.matchMedia('(prefers-color-scheme: dark)').matches)
    const newTheme = isDark ? 'light' : 'dark'
    document.documentElement.dataset.theme = newTheme
    localStorage.setItem('agy-theme', newTheme)
  })
}
