import { execFile, spawn } from 'node:child_process'
import { basename, isAbsolute } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

// Windows only. Mirrors the upstream "Autoplay" start mode: the launcher is started fresh with /autoplay and brings the game up itself.
// Launching through the launcher UI, forced account switching and maintenance detection depend on screen OCR in the upstream host and are not ported.

export const gameProcess = 'HTGame.exe'
export const launcherExes = ['NTEGame.exe', 'NTEGlobalGame.exe', 'NTETWGame.exe', 'NTEGlobalLauncher.exe']
const autoplayTimeout = 180_000
const gameExitTimeout = 90_000
const launcherExitTimeout = 15_000

function powershell(script: string, env: Record<string, string>, signal?: AbortSignal) {
  return new Promise<string>((resolve, reject) => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$ErrorActionPreference = "Stop"\n${script}`], {
    env: { ...process.env, ...env }, windowsHide: true, signal, timeout: 15_000,
  }, (error, stdout) => error ? reject(error) : resolve(stdout)))
}

/** Processes whose image name matches. A path restricts the match to that executable. */
async function find(name: string, path?: string, signal?: AbortSignal) {
  const out = await powershell([
    '$name = [System.IO.Path]::GetFileNameWithoutExtension($env:MAS_PROGRAM_NAME)',
    'Get-Process | Where-Object { $_.ProcessName -eq $name -and (!$env:MAS_PROGRAM_PATH -or !$_.Path -or $_.Path -eq $env:MAS_PROGRAM_PATH) } |',
    '  ForEach-Object { "$($_.Id) $([int]($_.MainWindowHandle -ne 0))" }',
  ].join('\n'), { MAS_PROGRAM_NAME: name, MAS_PROGRAM_PATH: path ?? '' }, signal)
  return out.split(/\r?\n/u).map(line => line.trim().split(' ')).filter(parts => parts[0]).map(([id, window]) => ({ id: Number(id), window: window === '1' }))
}

export async function programRunning(name: string, path?: string, signal?: AbortSignal) { return (await find(name, path, signal)).length > 0 }

/** Whether any process started from inside `directory` (an OK-NTE install) is running. */
export async function runningUnder(directory: string, signal?: AbortSignal) {
  const out = await powershell([
    '$root = [System.IO.Path]::GetFullPath($env:MAS_PROGRAM_ROOT).TrimEnd([char]92) + [char]92',
    'Get-Process | Where-Object { $_.Path -and $_.Path.StartsWith($root, [System.StringComparison]::OrdinalIgnoreCase) } | ForEach-Object { $_.Id }',
  ].join('\n'), { MAS_PROGRAM_ROOT: directory }, signal)
  return out.trim().length > 0
}

export async function stopProgram(name: string, path?: string, signal?: AbortSignal) {
  const processes = await find(name, path, signal)
  for (const { id } of processes) {
    await new Promise<void>(resolve => execFile('taskkill.exe', ['/PID', String(id), '/T', '/F'], { windowsHide: true, signal }, () => resolve()))
  }
  return processes.length
}

async function waitUntil(condition: () => Promise<boolean>, timeout: number, signal: AbortSignal, interval = 2000) {
  const deadline = Date.now() + timeout
  for (;;) {
    signal.throwIfAborted()
    if (await condition()) return true
    if (Date.now() >= deadline) return false
    await delay(interval, undefined, { signal })
  }
}

export type GameSettings = { launch: boolean; launcher: string; waitSeconds: number; arguments: string[]; closeOnFinish: boolean }

export function validateLauncher(path: string) {
  if (!isAbsolute(path) || !/\.exe$/iu.test(path)) throw new Error('请选择异环启动器的 exe 文件（NTELauncher 目录下）')
  if (basename(path).toLowerCase() === 'htgame.exe') throw new Error('异环必须经启动器拉起，请选择 NTELauncher 下的启动器而不是 HTGame.exe')
}

/** Starts the game through the launcher unless it is already running. Returns false when it was already running. */
export async function launchGame(settings: GameSettings, signal: AbortSignal, log: (line: string) => void) {
  validateLauncher(settings.launcher)
  log('正在检查异环客户端进程...')
  if (await programRunning(gameProcess, undefined, signal)) {
    log(settings.arguments.length ? '检测到客户端已在运行，跳过启动（本轮不会应用启动参数）' : '检测到客户端已在运行，跳过启动')
    return false
  }
  // The launcher is single-instance: a resident one would only raise its old window and ignore /autoplay.
  const launcherName = basename(settings.launcher)
  const resident = launcherExes.filter(name => name.toLowerCase() !== launcherName.toLowerCase()).concat(launcherName)
  let found = false
  for (const name of resident) if (await stopProgram(name, undefined, signal)) found = true
  if (found) {
    log('检测到启动器已在运行，已关闭后重新静默拉起')
    const gone = await waitUntil(async () => !(await Promise.all(resident.map(name => programRunning(name, undefined, signal)))).some(Boolean), launcherExitTimeout, signal, 1000)
    if (!gone) throw new Error('无法确认启动器已退出，请手动关闭后重试')
  }
  const child = spawn(settings.launcher, ['/autoplay', ...settings.arguments], { detached: true, stdio: 'ignore', shell: false, windowsHide: false })
  await new Promise<void>((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject) })
  child.unref()
  log(`启动器已带 /autoplay 静默拉起，正在等待游戏窗口出现（最迟 ${autoplayTimeout / 1000}s）...`)
  const appeared = await waitUntil(async () => (await find(gameProcess, undefined, signal)).some(entry => entry.window), autoplayTimeout, signal)
  if (!appeared) throw new Error('/autoplay 静默启动未出现游戏窗口（超时），请人工确认启动器状态')
  log('已检测到异环游戏窗口')
  const ready = settings.waitSeconds > 0 ? settings.waitSeconds : 60
  log(`游戏窗口已出现，等待游戏完成启动（${ready}s）...`)
  await delay(ready * 1000, undefined, { signal })
  log('游戏启动完成')
  return true
}

/** Waits for the game to exit; kills it (and the launcher) when asked and it is still there. */
export async function settleGame(options: { kill: boolean; launcher?: string }, log: (line: string) => void) {
  const signal = AbortSignal.timeout(gameExitTimeout + 20_000)
  try {
    // ok-nte -e quits the game on its own after about 70 seconds. Starting the next account before that reuses a dying window.
    const exited = await waitUntil(async () => !(await programRunning(gameProcess, undefined, signal)), gameExitTimeout, signal, 3000)
    if (!exited) {
      if (!options.kill) { log('等待游戏退出超时，下一个账号可能复用残留窗口'); return }
      log('游戏未在预期时间内退出，正在强制关闭')
      await stopProgram(gameProcess, undefined, signal)
    }
    if (options.kill && options.launcher) {
      for (const name of new Set([basename(options.launcher), ...launcherExes])) await stopProgram(name, undefined, signal)
    }
  } catch (error) {
    log(`收尾游戏进程时出错: ${error instanceof Error ? error.message : String(error)}`)
  }
}
