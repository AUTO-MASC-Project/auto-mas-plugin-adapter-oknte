import { basename, dirname, isAbsolute, join } from 'node:path'
import { textList, type AdapterSpec } from '@auto-mas/plugin-sdk/server/adapters'
import type { Field, Input } from '@auto-mas/plugin-sdk/server/ui'
import { executableField, existingPath, nativeAdapter, prepareExecutable, requiredText, optionalText, windowsOnly } from '../../shared/game-plugins/native.ts'
import { nativeConfigurationComponents, type NativeConfigurationSource } from '../../shared/game-plugins/native-config.ts'
import { oknteEditorComponents, selectOkNteConfiguration } from './oknte-settings.ts'

const tasks = [
  ['1', '启动游戏', '1'], ['2', '日常任务', '2'], ['3', '自动钓鱼', 'FishingTask'],
  ['4', '异象界域', 'AnomalyTask'], ['5', '异象追猎', 'AnomalyHunter'], ['6', '音游', 'RhythmTask'],
  ['7', '店长特供', 'OwnerSelectionTask'], ['8', '粉爪大劫案', 'AutoHeistTask'], ['9', '呗果智能体', 'BagelAITools'],
  ['10', '自动小旋风', 'WhirlwindTask'], ['11', '九百九十九夜', 'DSDFarmTask'], ['12', '自动战斗检测诊断', 'CombatDetectionTestTask'],
  ['13', '诊断', 'DiagnosisTask'], ['14', '日常领取', 'DailyClaimTask'], ['15', '羁遇赠礼', 'GiftTask'],
  ['16', '一咖舍', 'CoffeeTask'], ['17', '喷泉签到', 'FountainTask'], ['18', '异象家具', 'FurnitureTask'], ['19', '影院约会', 'CinemaDateTask'],
].map(([value, label, cli]) => ({ value, label, cli }))

function accountTask(account: Input) {
  const selected = optionalText(account, 'taskIndex') || '2'
  const task = tasks.find(entry => entry.value === selected)
  if (!task) throw new Error('请选择 OK-NTE 支持的任务')
  if (account.exitOnFinish !== undefined && typeof account.exitOnFinish !== 'boolean') throw new Error('OK-NTE 任务结束选项无效')
  return { task, exitOnFinish: account.exitOnFinish !== false }
}

function markerField(label: string, key: string): Field[] {
  return [{ key: `${key}Markers`, label, hint: '补充上游日志判定。关键字模式用 | 分隔多项。' },
    { key: `${key}MarkerMode`, label: `${label}匹配方式`, kind: 'select', options: [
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
  return { command, cwd, args: ['-t', task.cli, ...(exitOnFinish ? ['-e'] : []), ...extraArgs], logs: {
    directory: logPath ? dirname(logPath) : join(cwd, 'logs'), filenames: { test: (name: string) => name.toLowerCase() === logFile },
    success: matchMarkers(config, 'success', exitOnFinish ? /Successfully Executed Task, Exiting Game and App!/u
      : /Successfully Executed Task|任务执行完成|\btask completed\b/iu),
    closeOnCompletion: !exitOnFinish,
    failure: matchMarkers(config, 'error', /Start task failed:|(?:\b\w+:)?info_set 错误(?=\s|$)/u),
  } }
}

export async function oknteNativeConfiguration(input: Input, editor: Input = {}): Promise<NativeConfigurationSource> {
  const { command, installRoot } = await prepareExecutable(input, 'OK-NTE 独立本体', ['ok-nte.exe'])
  await oknteLaunch({ command, installRoot })
  // Standalone config_folder is relative to the same directory as its direct entry.
  return selectOkNteConfiguration({ root: installRoot, directory: join(installRoot, 'configs'), command }, editor)
}

export const oknte: AdapterSpec = {
  id: 'oknte', title: '异环 · OK-NTE 独立本体日常 CLI', group: '游戏专项', supports: windowsOnly,
  description: '用官方 standalone body 的日常入口运行。客户端和日常任务沿用 OK-NTE 配置。',
  hostedAccountFields: ['taskIndex'],
  scriptFields: [
    executableField('独立本体 ok-nte.exe（同目录有 _internal）'),
    { key: 'extraArgs', label: '额外启动参数', kind: 'textarea', hint: '填写 JSON 字符串数组，每项作为单独的参数追加。' },
    { key: 'logPath', label: '日志文件覆盖', kind: 'hostpath', hint: '留空时读取安装目录下的 logs/ok-script.log。' },
    ...markerField('成功日志', 'success'),
    ...markerField('失败日志', 'error'),
  ],
  accountFields: [
    { key: 'taskIndex', label: '本账号执行的任务', kind: 'select', options: tasks.map(({ value, label }) => ({ value, label })), default: '2' },
    { key: 'exitOnFinish', label: '任务结束后关闭游戏并退出', kind: 'boolean', default: true },
  ],
  validateAccount(_script, account) { accountTask(account) },
  detailComponents: script => [...oknteEditorComponents(script), ...nativeConfigurationComponents('oknte', script)],
  prepare: async input => {
    const paths = await prepareExecutable(input, 'OK-NTE 独立本体', ['ok-nte.exe'])
    const config = { ...input, ...paths, extraArgs: textList(input.extraArgs) }
    await oknteLaunch(config)
    return config
  },
  run: nativeAdapter(oknteLaunch),
}
