import { basename, dirname, isAbsolute, join } from 'node:path'
import { runLogger } from '@auto-mas/plugin-sdk/server/logging'
import type { InstallationSnapshot } from '@auto-mas/plugin-sdk/server/environment'
import { textList, type AdapterSpec, type AdapterTargets, type IdleCheck } from '@auto-mas/plugin-sdk/server/adapters'
import type { Field, FormSection, Input } from '@auto-mas/plugin-sdk/server/ui'
import { existingPath, requiredText, optionalText, windowsOnly } from '@auto-mas/plugin-sdk/server/native-program'
import { nativeConfigurationComponents, type NativeConfigurationSource } from '@auto-mas/plugin-sdk/server/native-config'
import { gameDay, serverClock } from '@auto-mas/plugin-sdk/server/game-clock'
import { anchorFromOrdinal, type PlanBody, type PlanSlot } from '@auto-mas/plugin-sdk/server/plans'
import { oknteEditorComponents, selectOkNteConfiguration } from './oknte-settings.ts'
import { oknteConfigurationComponents } from './oknte-ui.ts'
import { anomalyModes, huntTargets, routineConfigsFile, routineFile, routinePatch, zoneLoops, zoneRewards, zoneTypes } from './oknte-config.ts'
import { builtinSuccess, defaultFailure, observeLog, parseTaskLog } from './oknte-log.ts'
import { gameExitSeconds, gameProcess, runningUnder, stopLaunchers, validateGame } from './oknte-game.ts'
import { oknteKind, oknteProgram, withProgram } from './oknte-program.ts'
import { oknteRun } from './oknte-run.ts'

const tasks = [
  ['1', '启动游戏', '1'], ['2', '日常任务', '2'], ['3', '自动钓鱼', 'FishingTask'],
  ['4', '异象界域', 'AnomalyTask'], ['5', '异象追猎', 'AnomalyHunter'], ['6', '音游', 'RhythmTask'],
  ['7', '店长特供', 'OwnerSelectionTask'], ['8', '粉爪大劫案', 'AutoHeistTask'], ['9', '呗果智能体', 'BagelAITools'],
  ['10', '自动小旋风', 'WhirlwindTask'], ['11', '九百九十九夜', 'DSDFarmTask'], ['12', '自动战斗检测诊断', 'CombatDetectionTestTask'],
  ['13', '诊断', 'DiagnosisTask'], ['14', '日常领取', 'DailyClaimTask'], ['15', '羁遇赠礼', 'GiftTask'],
  ['16', '一咖舍', 'CoffeeTask'], ['17', '喷泉签到', 'FountainTask'], ['18', '异象家具', 'FurnitureTask'], ['19', '影院约会', 'CinemaDateTask'],
].map(([value, label, cli]) => ({ value, label, cli }))

const configBases = [['native', '直接使用 OK-NTE 原生配置'], ['shared', '共享配置副本'], ['independent', '本账号独立配置副本']] as const

export function accountSettings(account: Input) {
  const base = optionalText(account, 'configBase') || 'native'
  if (!configBases.some(([value]) => value === base)) throw new Error('请选择有效的配置来源')
  return { base: base as 'native' | 'shared' | 'independent' }
}

function accountTask(account: Input) {
  const selected = optionalText(account, 'taskIndex') || '2'
  const task = tasks.find(entry => entry.value === selected)
  if (!task) throw new Error('请选择 OK-NTE 支持的任务')
  if (account.exitOnFinish !== undefined && typeof account.exitOnFinish !== 'boolean') throw new Error('OK-NTE 任务结束选项无效')
  return { task, exitOnFinish: account.exitOnFinish !== false }
}

const markerSection = '日志判定'

function markerField(label: string, key: string): Field[] {
  return [{ key: `${key}Markers`, label, section: markerSection, hint: '补充内置判定，关键字模式用 | 分隔多项。' },
    { key: `${key}MarkerMode`, label: `${label}匹配方式`, kind: 'select', section: markerSection, options: [
      { value: 'split', label: '关键字' }, { value: 'regex', label: '正则表达式' },
    ], default: 'split' }]
}

function matchMarkers(config: Input, type: 'success' | 'error', builtIn: RegExp) {
  const marker = optionalText(config, `${type}Markers`)
  const mode = optionalText(config, `${type}MarkerMode`) || 'split'
  if (!marker) return builtIn
  if (mode === 'split') {
    const items = marker.split('|').map(value => value.trim()).filter(Boolean)
    return { test: (line: string) => builtIn.test(line) || items.some(item => line.includes(item)) }
  }
  if (mode !== 'regex') throw new Error('请选择有效的日志匹配方式')
  try {
    const pattern = new RegExp(marker, 'u')
    return { test: (line: string) => builtIn.test(line) || pattern.test(line) }
  } catch (error) {
    throw new Error(`${type === 'success' ? '成功' : '失败'}日志正则表达式无效`, { cause: error })
  }
}

export async function oknteLaunch(config: Input, account: Input = {}) {
  const { task, exitOnFinish } = accountTask(account)
  const command = requiredText(config, 'command', 'OK-NTE 独立本体')
  const cwd = requiredText(config, 'installRoot', 'OK-NTE 独立本体目录')
  await existingPath(join(cwd, '_internal'), 'OK-NTE 独立本体的 _internal 目录', true)
  const logPath = optionalText(config, 'logPath')
  if (logPath && !isAbsolute(logPath)) throw new Error('OK-NTE 日志文件须为绝对路径')
  const logFile = logPath ? basename(logPath).toLowerCase() : 'ok-script.log'
  if (!logFile) throw new Error('请选择 OK-NTE 日志文件')
  const extraArgs = textList(config.extraArgs)
  if (extraArgs.some(arg => arg.includes('\u0000'))) throw new Error('启动参数不能包含空字符')
  return { task: task.value, exitOnFinish, command, cwd, args: ['-t', task.cli, ...(exitOnFinish ? ['-e'] : []), ...extraArgs], logs: {
    directory: logPath ? dirname(logPath) : join(cwd, 'logs'), filenames: { test: (name: string) => name.toLowerCase() === logFile },
    success: matchMarkers(config, 'success', exitOnFinish ? /Successfully Executed Task, Exiting Game and App!/u
      : builtinSuccess),
    closeOnCompletion: !exitOnFinish,
    failure: matchMarkers(config, 'error', defaultFailure),
  } }
}

export async function oknteNativeConfiguration(_config: Input, editor: Input, installation: Pick<InstallationSnapshot, 'path'> | undefined): Promise<NativeConfigurationSource> {
  const { command, installRoot } = await oknteProgram(installation)
  await oknteLaunch({ command, installRoot })
  // Standalone config_folder is relative to the same directory as its direct entry.
  return selectOkNteConfiguration({ root: installRoot, directory: join(installRoot, 'configs'), command }, editor)
}

/** Managed files live in `<install>/configs/`; they are restored only while no program from that install is running. */
const idle: IdleCheck = async files => {
  // OK-NTE only runs on Windows, so elsewhere nothing can hold the files.
  if (process.platform !== 'win32') return true
  for (const root of new Set(files.map(file => dirname(dirname(file))))) {
    if (await runningUnder(root)) return `OK-NTE 正在运行（${root}），关闭后再还原配置`
  }
  return true
}

/**
 * The host starts 异环 through the launcher: the game profile's 启动程序 is the launcher and 游戏进程 is HTGame.exe.
 * Without a selected game OK-NTE starts the game by itself.
 */
const targets: AdapterTargets = {
  supports: [{ kind: 'pc' }, { kind: 'other', note: '由 OK-NTE 自行启动游戏' }],
  games: ['neverness-to-everness'],
  desktopSession: true,
  // OK-NTE needs the game window; the original waited for it before starting.
  window: () => true,
  // Only `-e` (exitOnFinish) makes OK-NTE quit the game by itself.
  exitGraceSeconds: script => (script.accountConfig as Input | undefined)?.exitOnFinish !== false ? gameExitSeconds : 0,
  async beforeLaunch(plan, options) {
    if (!plan.game) return
    const launcher = validateGame(plan.game)
    const desktop = (options as { executionTarget?: string }).executionTarget === 'desktop-session'
    await stopLaunchers(launcher, options.signal, runLogger(options), desktop ? 'desktop-session' : 'main')
    const args = plan.game.args ?? []
    return { args: args.some(arg => arg.toLowerCase() === '/autoplay') ? args : ['/autoplay', ...args] }
  },
}

const oknteClock = serverClock('国服', 8, 5)
const staminaSection = '体力任务'
const keep = { value: '', label: '沿用 OK-NTE 配置' }
const choose = (values: string[]) => [keep, ...values.map(value => ({ value, label: value }))]
const anomalyLabels: Record<string, string> = { zone: '只做异象界域', hunt: '只做异象追猎', none: '都不做' }

/** Optional overrides of the daily routine files; empty keeps OK-NTE's configuration. All plannable. */
const staminaFields: Field[] = ([
  { key: 'anomaly', label: '体力任务', kind: 'select', options: [keep, ...anomalyModes.map(value => ({ value, label: anomalyLabels[value] }))] },
  { key: 'zoneStamina', label: '异象界域 目标消耗体力', kind: 'number', min: 0, max: 1000, step: 1 },
  { key: 'zoneType', label: '异象界域 任务类型', kind: 'select', options: choose(zoneTypes) },
  { key: 'zoneReward', label: '异象界域 具体奖励目标', kind: 'select', options: choose(zoneRewards) },
  { key: 'zoneSkill', label: '异能材料序号（1-5）', kind: 'number', min: 1, max: 5, step: 1 },
  { key: 'zoneDisc', label: '弧盘材料序号（1-5）', kind: 'number', min: 1, max: 5, step: 1 },
  { key: 'zoneCurtain', label: '空幕序号（1-6）', kind: 'number', min: 1, max: 6, step: 1 },
  { key: 'zoneLoop', label: '异象界域 循环模式', kind: 'select', options: choose(zoneLoops) },
  { key: 'huntStamina', label: '异象追猎 目标消耗体力', kind: 'number', min: 0, max: 1000, step: 1 },
  { key: 'huntTarget', label: '追猎目标', kind: 'select', options: choose(huntTargets) },
  { key: 'routinePatch', label: '补充覆写（JSON，可选）', kind: 'json-object',
    hint: '形如 {"DailyRoutineTaskConfigs.json": {"coffee": {"模式": "自动化"}}}，只允许日常任务两个文件，叠加在上面各项之后。' },
] satisfies Field[]).map(field => ({ ...field, section: staminaSection, plannable: true }))

type LegacyFieldMap = { key: string; values?: string[]; range?: [number, number] }
const legacyZone: Record<string, LegacyFieldMap> = {
  目标消耗体力: { key: 'zoneStamina', range: [0, 1000] }, 任务类型: { key: 'zoneType', values: zoneTypes },
  具体奖励目标: { key: 'zoneReward', values: zoneRewards }, 异能材料序号: { key: 'zoneSkill', range: [1, 5] },
  弧盘材料序号: { key: 'zoneDisc', range: [1, 5] }, 空幕序号: { key: 'zoneCurtain', range: [1, 6] }, 循环模式: { key: 'zoneLoop', values: zoneLoops },
}
const legacyHunt: Record<string, LegacyFieldMap> = {
  目标消耗体力: { key: 'huntStamina', range: [0, 1000] }, 追猎目标: { key: 'huntTarget', values: huntTargets },
}
function legacyValid(target: LegacyFieldMap, value: unknown) {
  if (target.values) return typeof value === 'string' && target.values.includes(value)
  return typeof value === 'number' && Number.isInteger(value) && value >= target.range![0] && value <= target.range![1]
}
const legacyWeekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

function legacyObject(value: unknown): Input {
  if (typeof value === 'string') {
    try { value = JSON.parse(value) } catch { return {} }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Input : {}
}

/** The account values of one original OkNtePlanKey (the reverse of routinePatch); what has no field goes to routinePatch. */
export function legacySlotValues(group: unknown): Input {
  const key = legacyObject(legacyObject(group).Key)
  const configs = legacyObject(key.Configs ?? key)
  const values: Input = {}
  const extra: Record<string, Input> = {}
  const rest = (file: string, name: string, value: unknown) => { (extra[file] ??= {})[name] = value }
  for (const [file, raw] of Object.entries(configs)) {
    const patch = legacyObject(raw)
    if (file === routineFile) {
      for (const [name, value] of Object.entries(patch)) {
        if (name !== 'Routine Items' || !Array.isArray(value)) { rest(file, name, value); continue }
        const enabled = new Map<string, boolean>()
        const others: unknown[] = []
        for (const item of value) {
          const id = legacyObject(item).id
          const on = legacyObject(item).enabled
          if ((id === 'daily_anomaly' || id === 'daily_anomaly_hunter') && typeof on === 'boolean' && Object.keys(legacyObject(item)).length === 2 && !enabled.has(id)) enabled.set(id, on)
          else others.push(item)
        }
        const zone = enabled.get('daily_anomaly'), hunt = enabled.get('daily_anomaly_hunter')
        if (zone !== undefined && hunt !== undefined && !(zone && hunt)) values.anomaly = zone ? 'zone' : hunt ? 'hunt' : 'none'
        else for (const id of ['daily_anomaly', 'daily_anomaly_hunter']) if (enabled.has(id)) others.push({ id, enabled: enabled.get(id) })
        if (others.length) rest(file, name, others)
      }
    } else if (file === routineConfigsFile) {
      for (const [task, value] of Object.entries(patch)) {
        const map = task === 'daily_anomaly' ? legacyZone : task === 'daily_anomaly_hunter' ? legacyHunt : undefined
        const settings = legacyObject(value)
        if (!map || value !== settings) { rest(file, task, value); continue }
        const left: Input = {}
        for (const [name, setting] of Object.entries(settings)) {
          const target = Object.hasOwn(map, name) ? map[name] : undefined
          if (target && legacyValid(target, setting)) values[target.key] = setting
          else left[name] = setting
        }
        if (Object.keys(left).length) rest(file, task, left)
      }
    }
    // Other files were never applied by the original either.
  }
  if (Object.keys(extra).length) values.routinePatch = JSON.stringify(extra, null, 2)
  return values
}

/** Original AUTO-MAS OkNtePlanConfig → a MASuzuran plan (docs/contracts/plans.md §2.9). */
export function legacyPlan(config: Input, now = new Date()): PlanBody | undefined {
  const info = legacyObject(config.Info)
  const slot = (group: unknown): PlanSlot | undefined => {
    const account = legacySlotValues(group)
    return Object.keys(account).length ? { account } : undefined
  }
  const name = typeof info.Name === 'string' && info.Name.trim() ? info.Name.trim() : undefined
  const body = (cycle: PlanBody['cycle'], base: PlanSlot | undefined, days: Record<string, PlanSlot | undefined>): PlanBody => ({
    ...(name ? { name } : {}), cycle, base: base ?? {},
    days: Object.fromEntries(Object.entries(days).filter((entry): entry is [string, PlanSlot] => Boolean(entry[1]))), dates: {},
  })
  const mode = info.Mode ?? 'Weekly'
  if (mode === 'ALL') return body({ kind: 'fixed' }, slot(config.ALL), {})
  if (mode === 'Weekly') return body({ kind: 'weekly' }, undefined, Object.fromEntries(legacyWeekdays.map((day, index) => [String(index), slot(config[day])])))
  if (mode !== 'Rotate') return undefined
  const length = Number(info.RotateDays ?? 7)
  if (!Number.isInteger(length) || length < 1 || length > 31) return undefined
  // A one-day rotation is the same every day.
  if (length === 1) return body({ kind: 'fixed' }, slot(config.Day1), {})
  return body({ kind: 'rotate', length, anchor: anchorFromOrdinal(length, gameDay(oknteClock, now)) }, undefined,
    Object.fromEntries(Array.from({ length }, (_, index) => [String(index + 1), slot(config[`Day${index + 1}`])])))
}

export const oknte: AdapterSpec = {
  id: 'oknte', title: '异环 · OK-NTE 独立本体日常 CLI', group: '游戏专项', supports: windowsOnly,
  installation: { kinds: [oknteKind], required: true },
  isolation: { mode: 'managed', idle }, targets,
  exceptions: [{ kind: 'plan.script-calendar', summary: 'OK-NTE 按本机星期判断异象巡礼的「每周开始运行日」',
    reason: 'OK-NTE 用本机日期决定异象巡礼本周从哪天开始，MASuzuran 无法关闭；覆写了该项时，游戏日仍是周日而本机已是周一的那段时间会改写为周一，与游戏日对齐。',
    scope: ['DailyRoutineTaskConfigs.json:anomaly_pilgrimage.每周开始运行日'] }],
  // The game changes days at 05:00 Beijing time.
  gameClock: oknteClock,
  description: `用官方 standalone body 的日常入口运行。客户端和日常任务沿用 OK-NTE 配置。由 MASuzuran 启动游戏时，请新建桌面游戏配置：启动程序选择 NTELauncher 下的启动器，游戏进程填写 ${gameProcess}，「就绪后等待」建议设为 60 秒；MASuzuran 会先关闭常驻启动器，再带 /autoplay 静默拉起。`,
  scriptFields: [
    { key: 'extraArgs', label: '额外启动参数', kind: 'textarea', hint: '填写 JSON 字符串数组，每项作为单独的参数追加。' },
    { key: 'logPath', label: '日志文件覆盖', kind: 'hostpath', hint: '留空时读取安装目录下的 logs/ok-script.log。' },
    ...markerField('成功日志', 'success'),
    ...markerField('失败日志', 'error'),
  ],
  scriptSections: [
    { title: '专项配置', description: 'OK-NTE 独立本体的启动参数和日志位置。' },
    { title: markerSection, description: '在内置成功与失败判定之外追加日志匹配。', collapsed: true },
  ] satisfies FormSection[],
  accountFields: [
    { key: 'taskIndex', label: '本账号执行的任务', level: 2, kind: 'select', options: tasks.map(({ value, label }) => ({ value, label })), default: '2' },
    { key: 'exitOnFinish', label: '任务结束后关闭游戏并退出', level: 3, kind: 'boolean', default: true },
    { key: 'configBase', label: '配置来源', level: 3, kind: 'select', default: 'native', options: configBases.map(([value, label]) => ({ value, label })),
      hint: '共享或独立副本在运行前临时放入 OK-NTE 配置目录，运行后还原原生配置；副本在托管详情中编辑。' },
    ...staminaFields,
  ],
  accountSections: [{ title: staminaSection, level: 2, description: '运行前覆写 OK-NTE 的日常任务配置；留空的项沿用 OK-NTE 配置。可在计划表中按天设置。', collapsed: true }],
  runDefaults: { attempts: 1, idleMinutes: 120 },
  parseTaskLog,
  observeLog: () => observeLog(),
  fromLegacy(legacy, scope) {
    const obj = (value: unknown): Input => value && typeof value === 'object' && !Array.isArray(value) ? value as Input : {}
    const str = (value: unknown) => typeof value === 'string' && value.trim() && !value.includes('[redacted]') ? value.trim() : undefined
    const data = obj(legacy.config)
    const out: Input = {}
    if (scope === 'account') {
      const task = obj(data.Task)
      const index = String(task.TaskIndex ?? '')
      if (/^([1-9]|1[0-9])$/u.test(index)) out.taskIndex = index
      if (typeof task.ExitOnFinish === 'boolean') out.exitOnFinish = task.ExitOnFinish
      const base = str(obj(data.Info).Base)
      if (base && configBases.some(([value]) => value === base)) out.configBase = base
      return out
    }
    const script = obj(data.Script)
    const absolute = (value: string | undefined) => value && /^(?:[a-z]:[\\/]|\\\\|\/)/iu.test(value) ? value : undefined
    const args = str(script.Arguments)
    if (args) out.extraArgs = JSON.stringify(args.split(/\s+/u).filter(Boolean))
    const log = absolute(str(script.LogPath))
    if (log && !/[%{}]/u.test(log)) out.logPath = log
    const marker = (key: string, mode: string, builtin: string[]) => {
      const value = str(script[key])
      if (!value || builtin.includes(value)) return
      out[key === 'SuccessLog' ? 'successMarkers' : 'errorMarkers'] = value
      out[key === 'SuccessLog' ? 'successMarkerMode' : 'errorMarkerMode'] = String(script[mode]).toLowerCase() === 'regex' ? 'regex' : 'split'
    }
    marker('SuccessLog', 'SuccessLogMode', ['Successfully Executed Task|任务执行完成'])
    marker('ErrorLog', 'ErrorLogMode', ['connected:False|Resolution Error|Timed out waiting for game process|Timed out waiting for launcher process'])
    return out
  },
  plans: {
    fromLegacy: (legacy, scope) => scope === 'plan' && legacy.type === 'OkNtePlanConfig' ? legacyPlan(legacy.config) : undefined,
  },
  validateAccount(_script, account) {
    accountTask(account)
    accountSettings(account)
    routinePatch(account)
  },
  detailComponents: script => [...oknteEditorComponents(script), ...oknteConfigurationComponents(script), ...nativeConfigurationComponents('oknte', script)],
  prepare: async (input, _previous, context) => {
    const config = { ...input, extraArgs: textList(input.extraArgs) }
    await oknteLaunch(await withProgram(config, context?.installation))
    return config
  },
  async validateRun(script) {
    await oknteProgram(script.installation)
    const target = script.target
    if (target?.kind === 'pc' && target.game) validateGame(target.game)
  },
  run: oknteRun(oknteLaunch, accountSettings),
}
