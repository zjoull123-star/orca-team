// Private lab only, with the socket-only test controller and synthetic provider replies.
import { DatabaseSync } from 'node:sqlite'
import { globSync, readFileSync } from 'node:fs'

export default async function test(x) {
  const { a, b, button, click, delay, query, root, assert, bridge, login, result } = x
  assert.match(root, /^\/tmp\/orca-n3\.[a-zA-Z0-9]{8}$/)
  const wait = async (test, reason) => {
    const until = Date.now() + 15000
    while (!await test()) {
      if (Date.now() > until) throw new Error(reason)
      await delay(140)
    }
  }
  const shots = async (name) => { await delay(325); await b.screenshot({ path: 'evidence/' + name + '.png' }) }
  const name = '四十'
  const host = () => b.getByRole('button', { name: /^四十,/ })
  const model = () => b.getByRole('button', { name: /^模型,/ })
  const effort = () => b.getByRole('button', { name: /^思考强度,/ })
  const settings = () => b.getByRole('button', { name: /^智能体和模型,/ })
  const input = () => b.getByRole('textbox', { name: '随心输入' })
  const labels = ['Qwen4 35B · 本地', 'Codex · GPT-6.3 Astra', 'Claude Code · Opus 5.5', 'agy · Gemini 4 Neon']
  const providers = ['Codex', 'Codex', 'Claude Code', 'Antigravity']
  const ids = ['qwen4-35b-a3b-uncensored-fp8', 'gpt-6.3-astra', 'claude-opus-5-5', 'gemini-4-neon-high']
  let consent = false
  const prompts = []
  b.on('dialog', async dialog => {
    const valid = dialog.type() === 'confirm' && dialog.message().includes('按需确认')
    prompts.push(valid && consent)
    if (valid && consent) await dialog.accept()
    else await dialog.dismiss()
  })
  await a.waitForURL('**/desktop/web-index.html**', {timeout: 35000})
  await bridge.start()
  await a.getByText('main', {exact:true}).first().waitFor({timeout:20000})
  await button(a, 'Got it').click({ timeout: 1500 }).catch(() => {})
  await login(b)
  await b.waitForURL('**/mobile/web-index.html**', {timeout:24000})
  await button(b, '新建 bot').waitFor({timeout:20000})
  const release = JSON.parse(readFileSync('../stage/dist/catalog.json'))[readFileSync('lab/program/orca/orcad/.version','utf8').trim()]
  for (const page of [a,b]) assert.equal(new URL(page.url()).pathname.split('/')[2], release)
  const devices = async () => (await query('SELECT count(distinct generation)::int AS instances,count(DISTINCT device)::int AS devices FROM team.devices WHERE bound'))[0]
  await wait(async () => (await devices()).devices === 2, 'Pairing')
  assert.equal((await devices()).instances, 1)
  const dirs = globSync(root + '/workspace/state/native/volumes/*/state/*/orca')
  assert.equal(dirs.length, 1)
  const records = () => {
    const db = new DatabaseSync(dirs[0] + '/profiles/local-default/profile-state.db', {readOnly:true})
    try { return JSON.parse(db.prepare("SELECT payload FROM profile_state_documents WHERE domain='bots'").get().payload) }
    finally { db.close() }
  }
  const bot = () => records().find(r => r.name === name)
  const soul = () => readFileSync(dirs[0] + '/bots/' + bot().folder + '/SOUL.md', 'utf8')
  const openSettings = async () => {
    await click(b,'事项')
    await click(b,'设置')
    await settings().click()
    await model().waitFor()
  }
  const send = async (engine, number) => {
    const text = '隔离样例 ' + number
    await input().fill(text)
    await b.getByRole('button',{ name: /^发送(消息)?$/ }).click()
    const reply = engine === 'local' ? /Test reply · local · [\s\S]*隔离样例 3/ : 'Test reply · ' + engine + ' · ' + text
    await b.getByText(reply, { exact: false }).first().waitFor({timeout:15000})
  }
  const switchModel = async index => {
    await model().click()
    await b.getByRole('radio', {name:labels[index],exact:true}).click()
    if (index === 1 || index === 3) {
      await b.getByText('切换到 ' + providers[index], {exact:true}).click()
    }
    await wait(() => bot()?.launch?.model === ids[index], 'Model not saved for ' + index)
  }
  const reopen = async () => {
    await b.reload()
    await host().waitFor({timeout:16000})
    await host().click()
    await input().waitFor({timeout:16000})
  }
  const openNew = async () => {
    await click(b, '新建 bot')
    await b.getByRole('menuitem',{name:'新建 bot'}).click()
    await b.getByRole('textbox',{name:'为你的 bot 命名'}).fill(name)
    await b.getByRole('textbox',{name:'身份'}).fill('安排')
    await model().waitFor()
  }
  const setEffort = async (label, level) => {
    await effort().click()
    await b.getByText(label, { exact: true }).last().click()
    await wait(() => level === 'medium' ? bot().launch.model === 'gemini-4-neon-medium' : bot().launch.options?.effort === level, 'Saved effort ' + level)
    await effort().waitFor()
  }
  Object.assign(x, { bot, send, reopen, shots, openSettings, switchModel, setEffort, effort, wait, records, model, settings, input, host, labels, ids })
  // The admin views use the same synthetic site. Never log an identity or a cookie.
  await (await import('./subscription-statistics.mjs')).default(x)
  await openNew()
  await shots('new-bot')
  for (const i of [3, 0, 1, 2]) {
    await model().click()
    await button(b,labels[i]).waitFor()
    if (i === 3) {
      for (const label of labels) await b.getByText(label,{exact:true}).first().waitFor()
      assert.equal(await b.getByRole('button',{ name: /^agy · / }).count(),8)
      assert.equal(await b.getByRole('button',{ name: /^Codex · / }).count(),9)
      // The selected option has the native radio role. Include that option too.
      const modelsForClaude={name:/^Claude Code · /}
      assert.equal(await b.getByRole('button',modelsForClaude).or(b.getByRole('radio',modelsForClaude)).count(),4)
      assert.equal(await b.getByText('Claude Code · Fable 5.1',{exact:true}).count(),0)
      await delay(300)
      await shots('model-picker')
    }
    await click(b,labels[i])
    await button(b,'智能体, ' + providers[i]).waitFor()
    await model().waitFor()
    assert.equal(await b.getByRole('textbox',{name:'身份'}).inputValue(),'安排')
  }
  await effort().click()
  await button(b,'很高').waitFor()
  await shots('effort-picker')
  await click(b,'很高')
  await button(b,'思考强度, 很高').waitFor()
  await shots('model-selected')
  await click(b,'创建')
  await b.getByText('已取消创建。',{exact:true}).waitFor()
  assert(!bot() && !bridge.sent.length)
  consent = true
  await click(b,'创建')
  await host().waitFor({ timeout: 15000 })
  await wait(() => bot()?.launch?.model === ids[2], 'No saved model')
  assert.equal(bot().launch.options.effort,'xhigh')
  assert.equal(bot().permissionMode, 'ask')
  assert(soul().includes('# 四十\n\n安排\n'))
  assert.deepEqual(prompts, [false,true])
  assert.equal(records().filter(r=>r.name===name).length, 1)
  await a.getByText('安排',{exact:true}).first().waitFor({timeout:10000})
  await host().click()
  await input().waitFor({timeout:10000})
  assert.equal(bridge.sent.length, 0)
  result('mobile-create', {release, ...await devices(), sampledModels:4, consent:prompts, savedPurpose:true, desktopVisible:true, automaticCloudRequests:0, launch:bot().launch})
  await send('claude',1)
  await shots('claude-chat')
  await openSettings()
  const first = bot().chatSessionId
  assert(first)
  await setEffort('最高','max')
  assert.equal(bot().chatSessionId,first)
  await shots('effort-updated')
  await reopen()
  await send('claude',5)
  await openSettings()
  await switchModel(1)
  await wait(() => bot().chatAgent === 'codex' && bot().chatSessionId !== first,'Old Claude Home retained')
  const second = bot().chatSessionId
  assert(second && bot().permissionMode === 'ask')
  await setEffort('超高','ultra')
  await shots('codex-choice')
  await reopen()
  await send('codex', 2)
  await openSettings()
  await switchModel(0)
  await setEffort('开启','high')
  assert.equal(bot().chatSessionId, second)
  await reopen()
  await send('local',3)
  await openSettings()
  await switchModel(3)
  await setEffort('中','medium')
  await wait(() => bot().chatAgent === 'antigravity' && bot().chatSessionId !== second, 'Old Codex Home retained')
  await reopen()
  await send('agy', 4)
  await shots('gemini-chat')
  const turns = bridge.sent.filter(m => !m.local || m.manual).map(m=>[m.engine, m.model, m.effort])
  assert.deepEqual(turns, [['claude',ids[2],'xhigh'],['claude',ids[2],'max'],['codex',ids[1],'ultra'],['qwen',ids[0],'high'],['agy','gemini-4-neon-medium','medium']])
  assert.equal(bridge.sent.filter(m=>m.engine === 'claude')[1].messages.length,3)
  assert(soul().includes('# 四十\n\n安排\n'))
  assert.equal(bot().permissionMode,'ask')
  result('mobile-model-change', {sameAgentSameHome:true, providerSwitched:true, persistedAcrossReload:true, syntheticTurns:turns, permission:'ask'})

  const agyHome = bot().chatSessionId
  const withinAgy = async (label, target, number) => {
    await openSettings()
    await model().click()
    if (number === 6) {
      await b.getByRole('radio',{name:'agy · Claude Sonnet 5.5',exact:true}).scrollIntoViewIfNeeded()
      await shots('agy-models')
    }
    await b.getByRole('radio',{name:'agy · '+label,exact:true}).click()
    await wait(() => bot().launch?.model === target, 'Wrong agy selection '+label)
    assert.equal(bot().chatAgent,'antigravity')
    assert.equal(bot().chatSessionId,agyHome)
  }
  await withinAgy('Claude Opus 5.5','claude-opus-5-5-medium',6)
  await shots('agy-claude')
  await reopen()
  await send('agy',6)
  await withinAgy('Orchestrator (Carbon)','gemini-pro-orchestrator',7)
  await model().waitFor()
  assert.equal(await effort().count(),0)
  await shots('agy-orchestrator')
  await reopen()
  await send('agy',7)
  await withinAgy('Gemini Helium','gemini-helium-high',8)
  await effort().click()
  await b.getByText('很高',{exact:true}).last().click()
  await wait(() => bot().launch?.model==='gemini-helium-xhigh','Helium effort')
  await reopen()
  await send('agy',8)
  const selected = bridge.sent.filter(m=>m.engine==='agy').map(m=>[m.model,m.effort])
  assert.deepEqual(selected, [['gemini-4-neon-medium','medium'],['claude-opus-5-5-medium','medium'],
    ['gemini-pro-orchestrator',null],['gemini-helium-xhigh','xhigh']])
  result('agy-mobile',{models:8,selected,sameHome:true})

  // Change the same Bot from the desktop without sending a separate turn.
  await a.getByText(name,{exact:true}).first().click()
  await click(a,'Home')
  await click(a,'Bot settings…')
  await click(a,'Agent , Antigravity')
  await click(a,'Select agent, Antigravity')
  await a.getByRole('option',{name:'Gemini Helium',exact:true,selected:true}).waitFor({timeout:8000})
  assert.equal(await a.getByRole('option').count(),8)
  await a.screenshot({path:'evidence/agy-desktop.png'})
  await a.getByRole('option',{name:'Gemini 4 Carbon',exact:true}).click()
  await a.getByRole('slider',{name:'Effort'}).press('End')
  await a.keyboard.press('Escape')
  await wait(() => bot().launch?.model?.startsWith('gemini-4-carbon'), 'Desktop agy selection')
  await openSettings()
  await button(b,'模型, Gemini 4 Carbon').waitFor({timeout:7000})
  await button(b,'思考强度, 高').waitFor({timeout:7000})
  await shots('agy-sync')
  await reopen()
  await send('agy',9)
  assert.equal(bridge.sent.filter(m=>m.engine==='agy').at(-1).model,'gemini-4-carbon-high')
  result('agy-desktop',{model:'gemini-4-carbon-high',mobileSynced:true})
  await click(a,'Select agent, Antigravity')
  await a.getByRole('tab',{name:'Codex',exact:true}).click()
  await click(a,'Switch to Codex')
  const slider = a.getByRole('slider',{name:'Effort'})
  await a.getByRole('option',{name:labels[1],exact:true}).waitFor()
  assert.equal(await a.getByRole('option',{name:/^(agy|Claude Code) · /}).count(),0)
  await slider.press('End')
  await a.keyboard.press('Escape')
  await wait(() => bot()?.launch?.model === ids[0] && bot().launch.options?.effort === 'high','Desktop effort-only edit')
  await click(a,'Select agent, Codex')
  await a.getByRole('option',{name:labels[1],exact:true}).click()
  await wait(() => bot()?.launch?.model === ids[1], 'Desktop explicit selection')
  await slider.press('End')
  await a.keyboard.press('Escape')
  await wait(() => bot()?.launch?.options?.effort === 'persistent','Desktop explicit effort')
  await openSettings()
  await button(b,'模型, GPT-6.3 Astra').waitFor()
  await button(b,'思考强度, 持续').waitFor()
  await shots('sync-back')
  assert.equal(bridge.sent.filter(m=>!m.local).length,8)
  result('desktop-to-mobile', {effortOnly:true, agentFiltered:true, launch:bot().launch, noExtraCloudTurn:true})
}
