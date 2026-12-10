import { join } from 'node:path'
import type { AdapterSpec } from '@auto-mas/plugin-sdk/server/adapters'
import type { Input } from '@auto-mas/plugin-sdk/server/ui'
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

async function oknteLaunch(config: Input, account: Input = {}) {
  const { task, exitOnFinish } = accountTask(account)
  const command = requiredText(config, 'command', 'OK-NTE 独立本体')
  const cwd = requiredText(config, 'installRoot', 'OK-NTE 独立本体目录')
  await existingPath(join(cwd, '_internal'), 'OK-NTE 独立本体的 _internal 目录', true)
  return { command, cwd, args: ['-t', task.cli, ...(exitOnFinish ? ['-e'] : [])], logs: {
    directory: join(cwd, 'logs'), filenames: /^ok-script\.log$/u,
    success: exitOnFinish ? /Successfully Executed Task, Exiting Game and App!/u
      : /Successfully Executed Task|任务执行完成|\btask completed\b/iu,
    closeOnCompletion: !exitOnFinish,
    failure: /Start task failed:|(?:\b\w+:)?info_set 错误(?=\s|$)/u,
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
  scriptFields: [executableField('独立本体 ok-nte.exe（同目录有 _internal）')],
  accountFields: [
    { key: 'taskIndex', label: '本账号执行的任务', kind: 'select', options: tasks.map(({ value, label }) => ({ value, label })), default: '2' },
    { key: 'exitOnFinish', label: '任务结束后关闭游戏并退出', kind: 'boolean', default: true },
  ],
  validateAccount(_script, account) { accountTask(account) },
  detailComponents: script => [...oknteEditorComponents(script), ...nativeConfigurationComponents('oknte', script)],
  prepare: async input => {
    const config = await prepareExecutable(input, 'OK-NTE 独立本体', ['ok-nte.exe'])
    await oknteLaunch(config)
    return config
  },
  run: nativeAdapter(oknteLaunch),
}
