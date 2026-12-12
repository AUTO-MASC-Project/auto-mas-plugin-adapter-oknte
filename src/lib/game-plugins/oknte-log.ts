import type { AdapterTaskEvent, LogObserver, RunResult, TaskLogParser } from '@auto-mas/plugin-sdk/server/run-lifecycle'

// Ported from the upstream OK-NTE adapter (auto_proxy.py and push_log.py). Everything here is a pure function of log text.

export const fatalLogs = [
  { id: 'disconnected', needle: 'connected:False', message: 'OK-NTE 未连接游戏客户端' },
  { id: 'resolution', needle: 'Resolution Error', message: 'OK-NTE 游戏分辨率不符合要求' },
  { id: 'game-timeout', needle: 'Timed out waiting for game process', message: 'OK-NTE 等待游戏进程超时' },
  { id: 'launcher-timeout', needle: 'Timed out waiting for launcher process', message: 'OK-NTE 等待启动器进程超时' },
] as const

export const builtinSuccess = /Successfully Executed Task|任务执行完成|\btask completed\b/iu
export const defaultFailure = /Start task failed:|(?:\b\w+:)?info_set 错误(?=\s|$)/u

export function fatalLog(line: string) { return fatalLogs.find(entry => line.includes(entry.needle)) }

export const dailyTaskIndex = '2'

const aliasGroups: [string, string[]][] = [
  ['异象巡礼', ['Anomaly Pilgrimage', '異象巡禮', '異象巡礼', '이상 순례', 'Peregrinación de anomalías', 'Peregrinação de anomalias']],
  ['异象界域', ['Anomaly Zone', '異象界域', 'アノマリーゾーン', '아노말리 존', 'Zona de Anomalías', 'Zona de Anomalias']],
  ['异象追猎', ['Anomaly Hunts', '異象追獵', '異象ハント', '이소 추적', 'Caza de anomalías', 'Caça às Anomalias']],
  ['一咖舍', ['Cafe', 'カフェ', '카페', 'Cafetería', 'Cafeteria']],
  ['日常领取', ['Daily Claim', '日常領取', 'デイリー受取', '일일 수령', 'Reclamación diaria', 'Resgate Diário']],
  ['影院约会', ['Cinema Date', '影院約會', '映画館デート', '영화관 데이트', 'Cita en el cine', 'Encontro no Cinema']],
  ['喷泉签到', ['Fountain Check-in', '噴泉簽到', '噴水サインイン', '분수 출석 체크', 'Registro de fuente', 'Check-in da Fonte']],
  ['异象家具', ['Anomaly Furniture', '異象家具', 'アノマリー家具', '아노말리 가구', 'Muebles de anomalía', 'Móveis de Anomalia']],
  ['羁遇赠礼', ['Bond Gifts', '羈遇贈禮', '絆の贈り物', '인연 선물', 'Regalos de vínculo', 'Presentes de vínculo']],
  ['商店购买', ['Store Purchase', '商店購買', 'ショップ購入', '상점 구매', 'Compra en tienda', 'Compra na loja']],
]
const aliases = new Map(aliasGroups.flatMap(([name, list]) => list.map(alias => [alias, name] as const)))
export const dailyName = (name: string) => aliases.get(name) ?? name

const claimNodes = ['日常领取', 'Daily Claim']
const routineStartMarker = 'DailyRoutineTask:开始执行日常任务'
const routineEndMarker = 'DailyRoutineTask:结束执行日常任务'
const taskEvent = /DailyRoutineTask:(开始任务|任务失败|任务完成): (.+?)\s*$/u
const summaryEvent = /DailyRoutineTask:info_set (success|failed|skipped)(?:[ \t]+(.*)|[ \t]*$)/u
const routineSuccess = /DailyRoutineTask:info_set success\s*(\[[^\r\n]*\])/gu
const routineSkipped = /DailyRoutineTask:info_set skipped\s*(\[[^\r\n]*\])/gu
const legacySuccess = /DailyTask:info_set success\s*(\[[^\r\n]*\])/gu
const legacyRequired = '完成每日活跃度'

const quoted = String.raw`'(?:[^'\\\r\n]|\\.)*'|"(?:[^"\\\r\n]|\\.)*"`
const pythonList = new RegExp(String.raw`^\[\s*(?:(?:${quoted})(?:\s*,\s*(?:${quoted}))*\s*,?\s*)?\]$`, 'u')

function unquote(token: string) {
  return token.slice(1, -1).replace(/\\(.)/gu, (_, char: string) => char === 'n' ? '\n' : char === 't' ? '\t' : char)
}

/** Parses a Python list-of-strings literal. Returns undefined when the text is not one. */
export function pythonStringList(raw: string): string[] | undefined {
  const text = raw.trim()
  if (!pythonList.test(text)) return undefined
  return [...text.matchAll(new RegExp(quoted, 'gu'))].map(match => unquote(match[0]))
}

function looseList(raw: string): string[] {
  return pythonStringList(raw) ?? raw.trim().replace(/^\[|\]$/gu, '').split(',').map(item => item.trim().replace(/^['"]|['"]$/gu, '')).filter(Boolean)
}

function summaryList(raw: string): string[] | undefined {
  return pythonStringList(raw)?.map(dailyName)
}

export type DailyRequirements = { activity: boolean; claim: boolean }

/** Reads which routine items must have run from the effective DailyRoutineTask.json / DailyTask.json text. */
export function dailyRequirements(routine?: string, legacy?: string): DailyRequirements {
  const parse = (text: string): unknown => { try { return JSON.parse(text.replace(/^﻿/u, '')) } catch { return undefined } }
  if (routine !== undefined) {
    const data = parse(routine) as { 'Routine Items'?: unknown } | undefined
    const items = data && typeof data === 'object' ? data['Routine Items'] : undefined
    if (!Array.isArray(items)) return { activity: true, claim: true }
    const record = (item: unknown): item is Record<string, unknown> => Boolean(item) && typeof item === 'object'
    const activity = items.some(item => record(item) && (item.id === 'daily_anomaly' || item.id === 'daily_anomaly_hunter') && Boolean(item.enabled))
    const claim = items.find(item => record(item) && item.id === 'daily_claim')
    return { activity, claim: record(claim) ? Boolean(claim.enabled) : true }
  }
  if (legacy !== undefined) {
    const data = parse(legacy) as Record<string, unknown> | undefined
    if (data && typeof data === 'object' && legacyRequired in data) return { activity: Boolean(data[legacyRequired]), claim: true }
  }
  return { activity: true, claim: true }
}

export type DailyVerdict = { error?: string; cinemaOnly: boolean; stopRetry: boolean; exempt: string[] }

function cinemaReason(segment: string): [string, boolean] {
  if (segment.includes('CinemaDateTask:影院约会准备失败, 重试已用尽')) return ['约会准备失败，OK-NTE 已用尽内部重试', false]
  if (segment.includes('CinemaDateTask:left_click fallback_target')) return ['已尝试备用角色，约会结果未确认', false]
  if (/CinemaDateTask:找到目标 [^\r\n]* 但不可用/u.test(segment)) return ['指定的约会角色当前不可选', true]
  if (segment.includes('CinemaDateTask:未找到任何可选目标')) return ['未识别到可选约会角色', true]
  return ['OK-NTE 未提供具体的失败原因', false]
}

const stamina: Record<string, number> = { 异象追猎: 60, 异象界域: 40 }

/** Checks the sub-task results of the daily routine (-t 2) instead of trusting the overall success line. */
export function analyzeDaily(fullLog: string, requirements: DailyRequirements): DailyVerdict {
  let log = fullLog
  const startAt = log.lastIndexOf(routineStartMarker)
  const hasRoutine = startAt >= 0
  let complete = false
  if (hasRoutine) {
    const after = log.slice(startAt + routineStartMarker.length)
    const endAt = after.indexOf(routineEndMarker)
    const trailing = endAt >= 0 ? after.slice(endAt + routineEndMarker.length) : ''
    log = endAt >= 0 ? after.slice(0, endAt) : after
    const trailingEvent = trailing.split(/\r?\n/u).some(line => taskEvent.test(line) || summaryEvent.test(line))
    if (trailingEvent) log = trailing
    else if (endAt >= 0 && !trailing.includes('DailyRoutineTask:')) complete = true
  }

  const summaries: [string, string[] | undefined][] = []
  const recorded = new Set<string>()
  const exempt = new Set<string>()
  const failures: string[] = []
  const addFailure = (name: string) => { if (!failures.includes(name)) failures.push(name) }
  const cinemaSegments: (string | undefined)[] = []
  let taskStart: string | undefined
  let taskLines: string[] = []
  let claimCompleted = false

  for (const line of log.split(/\r?\n/u)) {
    const summary = summaryEvent.exec(line)
    const event = taskEvent.exec(line)
    if (summary) summaries.push([summary[1], summaryList(summary[2] ?? '')])
    else if (event) {
      const name = dailyName(event[2])
      if (event[1] === '开始任务') {
        taskStart = name
        taskLines = []
        continue
      }
      if (event[1] === '任务失败') {
        recorded.add(name)
        const segment = taskLines.join('\n')
        const readings = [...segment.matchAll(/info_set 当前体力 (\d+)/gu)]
        const limit = stamina[name]
        const insufficient = name === taskStart && limit !== undefined && segment.includes('体力不足，退出') && readings.length > 0
          && Number(readings.at(-1)![1]) > 0 && Number(readings.at(-1)![1]) < limit
        if (insufficient) exempt.add(name)
        else addFailure(name)
        if (name === '影院约会') cinemaSegments.push(name === taskStart ? segment : undefined)
      } else if (name === '日常领取') claimCompleted = true
    } else {
      if (taskStart !== undefined) taskLines.push(line)
      continue
    }
    taskStart = undefined
    taskLines = []
  }

  const failedSummaries = summaries.filter(([kind]) => kind === 'failed').map(([, items]) => items)
  for (const items of failedSummaries) for (const name of items ?? []) if (!recorded.has(name)) addFailure(name)
  const summaryFailed = failedSummaries.length === 1 ? failedSummaries[0] : undefined
  const exemptList = [...exempt]
  const result = (error?: string, cinemaOnly = false, stopRetry = false): DailyVerdict => ({ error, cinemaOnly, stopRetry, exempt: exemptList })

  const onlyCinema = failures.length === 1 && failures[0] === '影院约会' && [...recorded].every(name => name === '影院约会' || exempt.has(name))
  if (onlyCinema && complete && summaries.map(([kind]) => kind).join() === 'success,failed,skipped' && summaries.every(([, items]) => items)
    && summaryFailed && summaryFailed.length === recorded.size && summaryFailed.every(name => recorded.has(name))
    && cinemaSegments.length === 1 && cinemaSegments[0] !== undefined) {
    const [detail, stopRetry] = cinemaReason(cinemaSegments[0])
    return result(stopRetry ? `仅影院约会失败，已停止整轮重试（${detail}）` : `OK-NTE 日常任务失败: 影院约会（${detail}）`, true, stopRetry)
  }

  if (failures.length) {
    const names = failures.filter(name => name !== '影院约会')
    if (failures.includes('影院约会')) names.push('影院约会')
    return result(`OK-NTE 日常任务失败: ${names.join('、')}`)
  }

  if (hasRoutine) {
    const claimLists = summaries.filter(([kind, items]) => kind !== 'failed' && items).map(([, items]) => items!)
    if (!complete && (!claimLists.length || log.includes('DailyRoutineTask error'))) return result('OK-NTE 日常任务未确认正常结束')
    if (claimCompleted || claimLists.some(items => items.includes('日常领取')) || (complete && !requirements.claim)) return result()
    return result('OK-NTE 日常任务未完成日常领取')
  }
  if (claimCompleted) return result()

  const success = [...log.matchAll(routineSuccess)]
  if (success.length) {
    const lists = [looseList(success.at(-1)![1])]
    const skipped = [...log.matchAll(routineSkipped)]
    if (skipped.length) lists.push(looseList(skipped.at(-1)![1]))
    return lists.some(items => items.some(name => claimNodes.includes(dailyName(name)))) ? result() : result('OK-NTE 日常任务未完成日常领取')
  }

  if (!requirements.activity) return result()
  const legacy = [...log.matchAll(legacySuccess)]
  if (!legacy.length) return result('OK-NTE 日常任务未确认完成每日活跃度')
  if (!looseList(legacy.at(-1)![1]).includes(legacyRequired)) return result('OK-NTE 日常任务未完成每日活跃度')
  return result()
}

// Node details and remaining stamina (push_log.py).

const anomalyCost = 40
const nodeRank = { success: 1, skipped: 2, failed: 3 } as const
type NodeStatus = keyof typeof nodeRank
export const nodeLabels: Record<NodeStatus, string> = { success: '成功', skipped: '跳过', failed: '失败' }

export class NodeTracker {
  private readonly order: string[] = []
  private readonly states = new Map<string, { status: NodeStatus; claimed: boolean }>()
  private current?: number
  private consumed = 0
  private taskStart = ''
  private activityClaimed = false

  private mark(status: NodeStatus, node: string, claimed = false) {
    const index = this.order.indexOf(node)
    if (index >= 0) this.order.splice(index, 1)
    this.order.push(node)
    const previous = this.states.get(node)
    if (!previous || nodeRank[status] >= nodeRank[previous.status]) this.states.set(node, { status, claimed })
  }

  line(text: string) {
    if (text.includes(routineStartMarker)) { this.taskStart = ''; this.activityClaimed = false }
    const started = /DailyRoutineTask:开始任务: (.+)/u.exec(text)
    if (started) { this.taskStart = dailyName(started[1].trim()); this.activityClaimed = false }
    const done = /任务完成: (.+)/u.exec(text)
    if (done) this.settle('success', dailyName(done[1].trim()))
    const failed = /任务失败: (.+)/u.exec(text)
    if (failed) this.settle('failed', dailyName(failed[1].trim()))
    const skipped = /info_set skipped \[(.*)\]/u.exec(text)
    if (skipped) for (const node of pythonStringList(`[${skipped[1]}]`) ?? []) this.mark('skipped', dailyName(node))
    if (text.includes('DailyClaimTask:活跃度奖励已领取')) this.activityClaimed = claimNodes.includes(this.taskStart)
    const reading = /当前体力 (\d+)/u.exec(text)
    if (reading) { this.current = Number(reading[1]); this.consumed = 0 }
    const units = /双倍次数: (\d+), 单倍次数: (\d+)/u.exec(text)
    if (units) this.consumed += (Number(units[1]) * 2 + Number(units[2])) * anomalyCost
    const spent = /共计消耗体力: (\d+)/u.exec(text)
    if (spent) this.consumed += Number(spent[1])
  }

  private settle(status: NodeStatus, node: string) {
    this.mark(status, node, status === 'success' && node === this.taskStart && this.activityClaimed)
    this.taskStart = ''
    this.activityClaimed = false
  }

  get nodes() { return this.order.map(name => ({ name, ...this.states.get(name)! })) }
  get remainingStamina() { return this.current === undefined ? undefined : Math.max(this.current - this.consumed, 0) }
  get failed() { return this.nodes.filter(node => node.status === 'failed').map(node => node.name) }
}

export function nodeRows(tracker: NodeTracker) {
  return tracker.nodes.map(node => ({ label: node.name, value: nodeLabels[node.status] + (node.claimed ? '（当日已领取）' : '') }))
}

export function nodeSections(tracker: NodeTracker): NonNullable<RunResult['sections']> {
  const sections: NonNullable<RunResult['sections']> = []
  const rows = nodeRows(tracker)
  if (rows.length) sections.push({ title: '日常节点详情', rows })
  const remaining = tracker.remainingStamina
  if (remaining !== undefined) sections.push({ title: '体力', rows: [{ label: '剩余体力', value: remaining }] })
  return sections
}

// Timeline events (stateless).

const routineEvent: AdapterTaskEvent = { id: 'daily-routine', label: '日常任务', status: 'started' }

export const parseTaskLog: TaskLogParser = line => {
  if (line.includes(routineStartMarker)) return routineEvent
  if (line.includes(routineEndMarker)) return { ...routineEvent, status: 'completed' }
  const task = taskEvent.exec(line)
  if (task) {
    const name = dailyName(task[2])
    const base = { id: `daily:${name}`, label: name }
    if (task[1] === '开始任务') return { ...base, status: 'started' }
    return task[1] === '任务失败' ? { ...base, status: 'failed', message: '任务失败' } : { ...base, status: 'completed' }
  }
  const skipped = /info_set skipped (\[.*\])/u.exec(line)
  const names = skipped && summaryList(skipped[1])
  if (names?.length) return names.map(name => ({ id: `daily:${name}`, label: name, status: 'skipped' as const }))
  return undefined
}

/** Accumulates node results and remaining stamina for the run summary. */
export function observeLog(): LogObserver {
  const tracker = new NodeTracker()
  return {
    line(text) { tracker.line(text) },
    finish(outcome): RunResult | undefined {
      const failed = tracker.failed
      const sections = nodeSections(tracker)
      if (!sections.length && outcome === 'success') return undefined
      const result: RunResult['outcome'] = failed.length || outcome === 'error' ? 'failed' : outcome === 'cancelled' ? 'incomplete' : 'completed'
      const remaining = tracker.remainingStamina
      const summary = failed.length ? `日常失败: ${failed.join('、')}` : remaining === undefined ? undefined : `剩余体力 ${remaining}`
      return { outcome: result, ...(summary ? { summary } : {}), ...(sections.length ? { sections } : {}) }
    },
  }
}
