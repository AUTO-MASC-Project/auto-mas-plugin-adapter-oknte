import { readFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { Adapter, Script } from '@auto-mas/plugin-sdk/server/execution'
import type { Input } from '@auto-mas/plugin-sdk/server/ui'
import { runObservedProcess } from '../../shared/game-plugins/native.ts'
import { planPatch, routineFile, type createHandoff } from './oknte-config.ts'
import { dailyRequirements, dailyTaskIndex, analyzeDaily, fatalLog } from './oknte-log.ts'
import { launchGame, programRunning, settleGame, stopProgram, launcherExes } from './oknte-game.ts'
import { plans } from './oknte-ui.ts'

/** Filled when the plugin's file and vault services are available. */
export const runtime: { handoff?: ReturnType<typeof createHandoff>; copyDirectory?: (scope: { scriptId: string; accountId?: string }) => Promise<string> } = {}

type Launch = {
  task: string; exitOnFinish: boolean; game?: import('./oknte-game.ts').GameSettings; forceClose: boolean
  command: string; cwd: string; args: string[]
  logs: { directory: string; filenames: Pick<RegExp, 'test'>; success: Pick<RegExp, 'test'>; failure?: Pick<RegExp, 'test'>; closeOnCompletion?: boolean }
}
type Settings = { base: 'native' | 'shared' | 'independent'; plan?: string }

const maxCollected = 200_000

export function oknteRun(build: (config: Input, account: Input) => Promise<Launch>, accountSettings: (account: Input) => Settings): Adapter {
  return async (script: Script, options) => {
    options.signal.throwIfAborted()
    const config = script.adapterConfig as Input ?? {}
    const account = script.accountConfig as Input ?? {}
    const launch = await build(config, account)
    const settings = accountSettings(account)
    const windows = process.platform === 'win32'
    const nativeDir = join(launch.cwd, 'configs')

    if (windows && await programRunning(basename(launch.command), launch.command, options.signal)) {
      throw new Error('检测到 OK-NTE 已在运行，请先关闭后再试')
    }

    const plan = settings.plan ? plans.get(settings.plan) : undefined
    if (settings.plan && !plan) throw new Error('所选计划表不存在')
    const patch = planPatch(plan)
    const copyId = settings.base === 'shared' ? { scriptId: script.id } : settings.base === 'independent' && script.accountId ? { scriptId: script.id, accountId: script.accountId } : undefined
    if (settings.base === 'independent' && !script.accountId) throw new Error('独立配置副本需要在账号上运行')

    let staged: Awaited<ReturnType<ReturnType<typeof createHandoff>['stage']>> | undefined
    let launched = false
    let success = false, failure: string | undefined
    const collected: string[] = []
    let size = 0
    let ok = false
    try {
      if (copyId || patch) {
        if (!runtime.handoff || !runtime.copyDirectory) throw new Error('宿主未提供插件文件或加密存储，无法使用配置副本或计划表')
        staged = await runtime.handoff.stage({ nativeDir, copyDir: copyId ? await runtime.copyDirectory(copyId) : undefined, patch, log: options.log })
      } else if (runtime.handoff) await runtime.handoff.recover(options.log)

      if (launch.game) launched = await launchGame(launch.game, options.signal, options.log)

      const { logs } = launch
      await runObservedProcess({ ...script, command: launch.command, args: launch.args, cwd: launch.cwd, env: { ...script.env } }, options, logs, {
        consume(line, source) {
          if (source !== 'file') return
          if (size < maxCollected) { collected.push(line); size += line.length + 1 }
          if (logs.success.test(line)) success = true
          const fatal = fatalLog(line)
          if (fatal) failure ??= fatal.message
          else if (logs.failure?.test(line)) failure = line.slice(0, 400)
        },
        get complete() { return success },
        get failed() { return Boolean(failure) },
        finish(processError) {
          if (failure) throw new Error(failure)
          if (processError) throw processError
          if (!success) throw new Error('上游日志未报告完成，请查看上游配置与本次运行日志')
        },
      }, logs.closeOnCompletion)

      if (launch.task === dailyTaskIndex) {
        let requirements = staged?.requirements
        if (!requirements) {
          const read = (name: string) => readFile(join(nativeDir, name), 'utf8').catch(() => undefined)
          requirements = dailyRequirements(await read(routineFile), await read('DailyTask.json'))
        }
        const verdict = analyzeDaily(collected.join('\n'), requirements)
        if (verdict.error) throw new Error(verdict.error)
      }
      ok = true
    } finally {
      await staged?.close(ok).catch(error => options.log(`还原 OK-NTE 配置失败: ${error instanceof Error ? error.message : String(error)}`))
      if (windows && launch.game && !options.signal.aborted) {
        const kill = launch.game.closeOnFinish && launch.forceClose
        if (launch.exitOnFinish) await settleGame({ kill, launcher: launch.game.launcher }, options.log)
        else if (launch.game.closeOnFinish) {
          await stopProgram('HTGame.exe').catch(() => {})
          if (kill) for (const name of new Set([basename(launch.game.launcher), ...launcherExes])) await stopProgram(name).catch(() => {})
        }
      } else if (windows && launch.exitOnFinish && !options.signal.aborted) {
        // Starting the next account while the game is still exiting reuses a dying window.
        await settleGame({ kill: false }, options.log)
      }
      void launched
    }
  }
}
