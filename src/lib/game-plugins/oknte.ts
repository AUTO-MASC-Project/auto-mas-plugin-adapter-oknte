import { basename, dirname, isAbsolute, join } from 'node:path'
import { textList, type AdapterSpec, type IdleCheck } from '@auto-mas/plugin-sdk/server/adapters'
import type { Field, FormSection, Input } from '@auto-mas/plugin-sdk/server/ui'
import { executableField, existingPath, prepareExecutable, requiredText, optionalText, windowsOnly } from '../../shared/game-plugins/native.ts'
import { nativeConfigurationComponents, type NativeConfigurationSource } from '@auto-mas/plugin-sdk/server/native-config'
import { oknteEditorComponents, selectOkNteConfiguration } from './oknte-settings.ts'
import { oknteConfigurationComponents, plans } from './oknte-ui.ts'
import { builtinSuccess, defaultFailure, observeLog, parseTaskLog } from './oknte-log.ts'
import { runningUnder, validateLauncher, type GameSettings } from './oknte-game.ts'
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
const gameSection = '游戏启动'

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

function number(config: Input, key: string, fallback: number, min: number, max: number) {
  const raw = config[key]
  if (raw === undefined || raw === null || raw === '') return fallback
  const value = typeof raw === 'string' ? Number(raw) : raw
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) throw new Error(`${key} 需要在 ${min} 到 ${max} 之间`)
  return value
}

export function gameSettings(config: Input): GameSettings | undefined {
  if (config.gameLaunch !== true) return undefined
  if (process.platform !== 'win32') throw new Error('由 MAS 启动异环游戏仅支持 Windows')
  const launcher = requiredText(config, 'gameLauncher', '异环启动器')
  validateLauncher(launcher)
  const args = textList(config.gameArgs)
  if (args.some(arg => arg.includes('\u0000'))) throw new Error('游戏启动参数不能包含空字符')
  return { launch: true, launcher, waitSeconds: number(config, 'gameWaitSeconds', 60, 1, 600), arguments: args, closeOnFinish: config.gameCloseOnFinish !== false }
}

export async function oknteLaunch(config: Input, account: Input = {}) {
  const { task, exitOnFinish } = accountTask(account)
  const game = gameSettings(config)
  if (config.gameForceClose !== undefined && typeof config.gameForceClose !== 'boolean') throw new Error('强制关闭选项无效')
  const command = requiredText(config, 'command', 'OK-NTE 独立本体')
  const cwd = requiredText(config, 'installRoot', 'OK-NTE 独立本体目录')
  await existingPath(join(cwd, '_internal'), 'OK-NTE 独立本体的 _internal 目录', true)
  const logPath = optionalText(config, 'logPath')
  if (logPath && !isAbsolute(logPath)) throw new Error('OK-NTE 日志文件须为绝对路径')
  const logFile = logPath ? basename(logPath).toLowerCase() : 'ok-script.log'
  if (!logFile) throw new Error('请选择 OK-NTE 日志文件')
  const extraArgs = textList(config.extraArgs)
  if (extraArgs.some(arg => arg.includes('\u0000'))) throw new Error('启动参数不能包含空字符')
  return { task: task.value, exitOnFinish, game, forceClose: config.gameForceClose === true, command, cwd, args: ['-t', task.cli, ...(exitOnFinish ? ['-e'] : []), ...extraArgs], logs: {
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

export const oknte: AdapterSpec = {
  id: 'oknte', title: '异环 · OK-NTE 独立本体日常 CLI', group: '游戏专项', supports: windowsOnly,
  isolation: { mode: 'managed', idle },
  exceptions: [{ kind: 'ui.editor', summary: 'OK-NTE 任务配置项由插件自带的编辑器编辑',
    reason: '配置项按所选的 OK-NTE 原生配置文件动态生成，声明式字段无法预先列出。', scope: ['configPatch'] }],
  description: '用官方 standalone body 的日常入口运行。客户端和日常任务沿用 OK-NTE 配置。',
  hostedAccountFields: ['taskIndex'],
  scriptFields: [
    executableField('独立本体 ok-nte.exe（同目录有 _internal）'),
    { key: 'extraArgs', label: '额外启动参数', kind: 'textarea', hint: '填写 JSON 字符串数组，每项作为单独的参数追加。' },
    { key: 'logPath', label: '日志文件覆盖', kind: 'hostpath', hint: '留空时读取安装目录下的 logs/ok-script.log。' },
    ...markerField('成功日志', 'success'),
    ...markerField('失败日志', 'error'),
    ...([
      { key: 'gameLaunch', label: '任务前由 MAS 静默启动游戏', kind: 'boolean', default: false,
        hint: '用启动器 /autoplay 拉起游戏并等待窗口，游戏已运行时跳过。不含启动器界面点击、强制切号和维护检测。' },
      { key: 'gameLauncher', label: '异环启动器 exe', kind: 'hostpath', visibleWhen: { key: 'gameLaunch', equals: true }, hint: 'NTELauncher 目录下的启动器，不要选 HTGame.exe。' },
      { key: 'gameArgs', label: '游戏启动参数', kind: 'textarea', visibleWhen: { key: 'gameLaunch', equals: true }, hint: '填写 JSON 字符串数组或每行一项。' },
      { key: 'gameWaitSeconds', label: '游戏窗口出现后的等待秒数', kind: 'number', default: 60, min: 1, max: 600, step: 1, visibleWhen: { key: 'gameLaunch', equals: true } },
      { key: 'gameCloseOnFinish', label: '任务后关闭游戏', kind: 'boolean', default: true, visibleWhen: { key: 'gameLaunch', equals: true } },
      { key: 'gameForceClose', label: '游戏未自行退出时强制关闭游戏与启动器', kind: 'boolean', default: false, visibleWhen: { key: 'gameLaunch', equals: true } },
    ] satisfies Field[]).map(field => ({ ...field, section: gameSection })),
  ],
  scriptSections: [
    { title: '专项配置', description: 'OK-NTE 独立本体的路径、启动参数和日志位置。' },
    { title: markerSection, description: '在内置成功与失败判定之外追加日志匹配。', collapsed: true },
    { title: gameSection, description: '由 MAS 通过启动器拉起异环；关闭时由 OK-NTE 自行处理游戏。' },
  ] satisfies FormSection[],
  accountFields: [
    { key: 'taskIndex', label: '本账号执行的任务', kind: 'select', options: tasks.map(({ value, label }) => ({ value, label })), default: '2' },
    { key: 'exitOnFinish', label: '任务结束后关闭游戏并退出', kind: 'boolean', default: true },
    { key: 'configBase', label: '配置来源', kind: 'select', default: 'native', options: configBases.map(([value, label]) => ({ value, label })),
      hint: '共享或独立副本在运行前临时放入 OK-NTE 配置目录，运行后还原原生配置；副本在托管详情中编辑。' },
    { key: 'okntePlan', label: '计划表（按天覆写日常配置）', kind: 'select', source: 'oknte.plan.choices', hint: '留空则不覆写。按北京时间 05:00 切日。' },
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
    const script = obj(data.Script), game = obj(data.Game)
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
    const launcher = absolute(str(game.Path))
    if (game.Enabled === true && game.LaunchBeforeTask === true && launcher && !/htgame\.exe$/iu.test(launcher)) {
      out.gameLaunch = true
      out.gameLauncher = launcher
      const gameArgs = str(game.Arguments)
      if (gameArgs) out.gameArgs = JSON.stringify(gameArgs.split(/\s+/u).filter(Boolean))
      if (typeof game.WaitTime === 'number') out.gameWaitSeconds = game.WaitTime
      if (typeof game.CloseOnFinish === 'boolean') out.gameCloseOnFinish = game.CloseOnFinish
      if (typeof game.IfForceClose === 'boolean') out.gameForceClose = game.IfForceClose
    }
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
  run: oknteRun(oknteLaunch, accountSettings),
}
