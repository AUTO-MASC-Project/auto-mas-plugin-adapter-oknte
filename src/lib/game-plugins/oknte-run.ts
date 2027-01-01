import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Adapter, Script } from '@auto-mas/plugin-sdk/server/execution'
import type { Input } from '@auto-mas/plugin-sdk/server/ui'
import { closeRunningPrograms, runObservedProcess } from '@auto-mas/plugin-sdk/server/native-program'
import { errorText, runLogger } from '@auto-mas/plugin-sdk/server/logging'
import { routineFile, routinePatch, stage } from './oknte-config.ts'
import { dailyRequirements, dailyTaskIndex, analyzeDaily, fatalLog } from './oknte-log.ts'
import { waitGameExit } from './oknte-game.ts'
import { withProgram } from './oknte-program.ts'

/** Filled when the plugin's file service is available. */
export const runtime: { copyDirectory?: (scope: { scriptId: string; accountId?: string }) => Promise<string> } = {}

type Launch = {
  task: string; exitOnFinish: boolean
  command: string; cwd: string; args: string[]
  logs: { directory: string; filenames: Pick<RegExp, 'test'>; success: Pick<RegExp, 'test'>; failure?: Pick<RegExp, 'test'>; closeOnCompletion?: boolean }
}
type Settings = { base: 'native' | 'shared' | 'independent' }

const maxCollected = 200_000

export function oknteRun(build: (config: Input, account: Input) => Promise<Launch>, accountSettings: (account: Input) => Settings): Adapter {
  return async (script: Script, options) => {
    options.signal.throwIfAborted()
    const config = await withProgram(script.adapterConfig as Input ?? {}, script.installation)
    const account = script.accountConfig as Input ?? {}
    const launch = await build(config, account)
    const settings = accountSettings(account)
    const nativeDir = join(launch.cwd, 'configs')

    const logger = runLogger(options)
    await closeRunningPrograms([launch.command], { signal: options.signal, logger, executionTarget: script.executionTarget })

    // Account values already carry today's plan (docs/contracts/plans.md §2.6).
    const patch = routinePatch(account, script.day)
    const copyId = settings.base === 'shared' ? { scriptId: script.id } : settings.base === 'independent' && script.accountId ? { scriptId: script.id, accountId: script.accountId } : undefined
    if (settings.base === 'independent' && !script.accountId) throw new Error('独立配置副本需要在账号上运行')

    let staged: Awaited<ReturnType<typeof stage>> | undefined
    let success = false, failure: string | undefined
    const collected: string[] = []
    let size = 0
    try {
      if (copyId || patch) {
        if (!options.files) throw new Error('宿主未提供托管文件会话，无法使用配置副本或体力任务覆写，请更新 MASuzuran')
        if (copyId && !runtime.copyDirectory) throw new Error('宿主未提供插件文件服务，无法使用配置副本')
        staged = await stage(options.files, { nativeDir, copyDir: copyId ? await runtime.copyDirectory!(copyId) : undefined, patch, logger })
      }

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
      }, { closeOnCompletion: logs.closeOnCompletion })

      if (launch.task === dailyTaskIndex) {
        let requirements = staged?.requirements
        if (!requirements) {
          const read = (name: string) => readFile(join(nativeDir, name), 'utf8').catch(() => undefined)
          requirements = dailyRequirements(await read(routineFile), await read('DailyTask.json'))
        }
        const verdict = analyzeDaily(collected.join('\n'), requirements)
        if (verdict.error) throw new Error(verdict.error)
      }
      await staged?.writeBack().catch(error => logger.warn(`保存 OK-NTE 配置副本失败：${errorText(error)}`))
    } finally {
      // The host puts the native configuration back once the run returns.
      staged?.release()
      // Without a selected game profile the host does not wait for the game (docs/contracts/targets.md §2.10), so the plugin does.
      if (launch.exitOnFinish && !options.signal.aborted && options.target?.kind !== 'pc') {
        await waitGameExit(logger, script.executionTarget === 'desktop-session' ? 'desktop-session' : 'main')
      }
    }
  }
}
