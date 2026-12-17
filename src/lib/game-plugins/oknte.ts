import { basename, dirname, isAbsolute, join } from 'node:path'
import { textList, type AdapterSpec, type AdapterTargets, type IdleCheck } from '@auto-mas/plugin-sdk/server/adapters'
import type { Field, FormSection, Input } from '@auto-mas/plugin-sdk/server/ui'
import { executableField, existingPath, prepareExecutable, requiredText, optionalText, windowsOnly } from '../../shared/game-plugins/native.ts'
import { nativeConfigurationComponents, type NativeConfigurationSource } from '@auto-mas/plugin-sdk/server/native-config'
import { oknteEditorComponents, selectOkNteConfiguration } from './oknte-settings.ts'
import { oknteConfigurationComponents, plans } from './oknte-ui.ts'
import { builtinSuccess, defaultFailure, observeLog, parseTaskLog } from './oknte-log.ts'
import { gameExitSeconds, gameProcess, runningUnder, stopLaunchers, validateGame } from './oknte-game.ts'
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
  const plan = optionalText(account, 'okntePlan')
  return { base: base as 'native' | 'shared' | 'independent', plan: plan || undefined }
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

export async function oknteNativeConfiguration(input: Input, editor: Input = {}): Promise<NativeConfigurationSource> {
  const { command, installRoot } = await prepareExecutable(input, 'OK-NTE 独立本体', ['ok-nte.exe'])
  await oknteLaunch({ command, installRoot })
  // Standalone config_folder is relative to the same directory as its direct entry.
  return selectOkNteConfiguration({ root: installRoot, directory: join(installRoot, 'configs'), command }, editor)
}

/** Managed files live in `<install>/configs/`; they are restored only while no program from that install is running. */
const idle: IdleCheck = async files => {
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
  // OK-NTE needs the game window; the original waited for it before starting.
  window: () => true,
  // Only `-e` (exitOnFinish) makes OK-NTE quit the game by itself.
  exitGraceSeconds: script => (script.accountConfig as Input | undefined)?.exitOnFinish !== false ? gameExitSeconds : 0,
  async beforeLaunch(plan, options) {
    if (!plan.game) return
    const launcher = validateGame(plan.game)
    if (process.platform === 'win32') await stopLaunchers(launcher, options.signal, options.log)
    const args = plan.game.args ?? []
    return { args: args.some(arg => arg.toLowerCase() === '/autoplay') ? args : ['/autoplay', ...args] }
  },
}

export const oknte: AdapterSpec = {
  id: 'oknte', title: '异环 · OK-NTE 独立本体日常 CLI', group: '游戏专项', supports: windowsOnly,
  isolation: { mode: 'managed', idle }, targets,
  exceptions: [{ kind: 'ui.editor', summary: 'OK-NTE 任务配置项由插件自带的编辑器编辑',
    reason: '配置项按所选的 OK-NTE 原生配置文件动态生成，声明式字段无法预先列出。', scope: ['configPatch'] }],
  description: `用官方 standalone body 的日常入口运行。客户端和日常任务沿用 OK-NTE 配置。由 MAS 启动游戏时，请新建桌面游戏配置：启动程序选择 NTELauncher 下的启动器，游戏进程填写 ${gameProcess}，「就绪后等待」建议设为 60 秒；MAS 会先关闭常驻启动器，再带 /autoplay 静默拉起。`,
  hostedAccountFields: ['taskIndex'],
  scriptFields: [
    executableField('独立本体 ok-nte.exe（同目录有 _internal）'),
    { key: 'extraArgs', label: '额外启动参数', kind: 'textarea', hint: '填写 JSON 字符串数组，每项作为单独的参数追加。' },
    { key: 'logPath', label: '日志文件覆盖', kind: 'hostpath', hint: '留空时读取安装目录下的 logs/ok-script.log。' },
    ...markerField('成功日志', 'success'),
    ...markerField('失败日志', 'error'),
  ],
  scriptSections: [
    { title: '专项配置', description: 'OK-NTE 独立本体的路径、启动参数和日志位置。' },
    { title: markerSection, description: '在内置成功与失败判定之外追加日志匹配。', collapsed: true },
  ] satisfies FormSection[],
  accountFields: [
    { key: 'taskIndex', label: '本账号执行的任务', kind: 'select', options: tasks.map(({ value, label }) => ({ value, label })), default: '2' },
    { key: 'exitOnFinish', label: '任务结束后关闭游戏并退出', kind: 'boolean', default: true },
    { key: 'configBase', label: '配置来源', kind: 'select', default: 'native', options: configBases.map(([value, label]) => ({ value, label })),
      hint: '共享或独立副本在运行前临时放入 OK-NTE 配置目录，运行后还原原生配置；副本在托管详情中编辑。' },
    { key: 'okntePlan', label: '计划表（按天覆写日常配置）', kind: 'select',
      options: [{ value: '', label: '不使用计划表' }], source: 'oknte.plans', hint: '留空则不覆写。按北京时间 05:00 切日。' },
  ],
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
    const command = absolute(str(script.ScriptPath))
    if (command) out.command = command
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
  validateAccount(_script, account) {
    accountTask(account)
    const { plan } = accountSettings(account)
    if (plan && !plans.get(plan)) throw new Error('所选计划表不存在')
  },
  detailComponents: script => [...oknteEditorComponents(script), ...oknteConfigurationComponents(script), ...nativeConfigurationComponents('oknte', script)],
  prepare: async input => {
    const paths = await prepareExecutable(input, 'OK-NTE 独立本体', ['ok-nte.exe'])
    const config = { ...input, ...paths, extraArgs: textList(input.extraArgs) }
    await oknteLaunch(config)
    return config
  },
  validateRun(script) {
    const target = script.target
    if (target?.kind === 'pc' && target.game) validateGame(target.game)
  },
  run: oknteRun(oknteLaunch, accountSettings),
}
