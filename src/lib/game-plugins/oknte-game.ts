import { execFile } from 'node:child_process'
import { basename, isAbsolute } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { windowsOnly } from '@auto-mas/plugin-sdk/server/native-program'
import { errorText, type RunLogger } from '@auto-mas/plugin-sdk/server/logging'

// Windows only: every function here throws on other systems. The host launches the game through the launcher (docs/contracts/targets.md); this mirrors the upstream "Autoplay" start mode:
// the launcher is started fresh with /autoplay and brings the game up itself.
// Launching through the launcher UI, forced account switching and maintenance detection depend on screen OCR in the upstream host and are not ported.

export const gameProcess = 'HTGame.exe'
export const launcherExes = ['NTEGame.exe', 'NTEGlobalGame.exe', 'NTETWGame.exe', 'NTEGlobalLauncher.exe']
const launcherExitTimeout = 15_000

async function powershell(script: string, env: Record<string, string>, signal?: AbortSignal) {
  const unavailable = windowsOnly()
  if (unavailable) throw new Error(unavailable)
  return new Promise<string>((resolve, reject) => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$ErrorActionPreference = "Stop"\n${script}`], {
    env: { ...process.env, ...env }, windowsHide: true, signal, timeout: 15_000,
  }, (error, stdout) => error ? reject(error) : resolve(stdout)))
}

/** Where a run takes place. Telling the two apart relies on Windows sessions. The main desktop and the desktop session must not touch each other's launcher or game. */
export type Place = 'main' | 'desktop-session'

const placeSession = [
  'if ($env:MAS_DESKTOP) {',
  "  Add-Type -Namespace Mas -Name Session -MemberDefinition '[DllImport(\"wtsapi32.dll\")] public static extern bool WTSGetChildSessionId(out uint id);'",
  '  $session = [uint32]::MaxValue',
  '  if (![Mas.Session]::WTSGetChildSessionId([ref]$session)) { $session = [uint32]::MaxValue }',
  '} else { $session = (Get-Process -Id $PID).SessionId }',
]

/** Processes whose image name matches. A path restricts the match to that executable, a place to the processes of that session. */
async function find(name: string, path?: string, signal?: AbortSignal, place?: Place) {
  const out = await powershell([
    ...place ? placeSession : [],
    '$name = [System.IO.Path]::GetFileNameWithoutExtension($env:MAS_PROGRAM_NAME)',
    `Get-Process | Where-Object { $_.ProcessName -eq $name -and (!$env:MAS_PROGRAM_PATH -or !$_.Path -or $_.Path -eq $env:MAS_PROGRAM_PATH)${place ? ' -and $_.SessionId -eq $session' : ''} } |`,
    '  ForEach-Object { "$($_.Id) $([int]($_.MainWindowHandle -ne 0))" }',
  ].join('\n'), { MAS_PROGRAM_NAME: name, MAS_PROGRAM_PATH: path ?? '', MAS_DESKTOP: place === 'desktop-session' ? '1' : '' }, signal)
  return out.split(/\r?\n/u).map(line => line.trim().split(' ')).filter(parts => parts[0]).map(([id, window]) => ({ id: Number(id), window: window === '1' }))
}

export async function programRunning(name: string, path?: string, signal?: AbortSignal, place?: Place) { return (await find(name, path, signal, place)).length > 0 }

/** Whether any process started from inside `directory` (an OK-NTE install) is running. */
export async function runningUnder(directory: string, signal?: AbortSignal) {
  const out = await powershell([
    '$root = [System.IO.Path]::GetFullPath($env:MAS_PROGRAM_ROOT).TrimEnd([char]92) + [char]92',
    'Get-Process | Where-Object { $_.Path -and $_.Path.StartsWith($root, [System.StringComparison]::OrdinalIgnoreCase) } | ForEach-Object { $_.Id }',
  ].join('\n'), { MAS_PROGRAM_ROOT: directory }, signal)
  return out.trim().length > 0
}

export async function stopProgram(name: string, path?: string, signal?: AbortSignal, place?: Place) {
  const processes = await find(name, path, signal, place)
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

/**
 * `ok-nte -e` quits the game on its own about 70 seconds after the task; starting the next account earlier reuses a dying window.
 * The host waits for this only for a selected game profile (exitGraceSeconds); without one OK-NTE started the game and the plugin waits.
 */
export const gameExitSeconds = 90

export async function waitGameExit(logger: RunLogger, place: Place) {
  const signal = AbortSignal.timeout((gameExitSeconds + 20) * 1000)
  try {
    const exited = await waitUntil(async () => !(await programRunning(gameProcess, undefined, signal, place)), gameExitSeconds * 1000, signal, 3000)
    if (!exited) logger.warn('等待游戏退出超时，下一个账号可能复用残留窗口')
  } catch (error) {
    logger.warn(`等待游戏退出时出错：${errorText(error)}`)
  }
}

export function validateLauncher(path: string | undefined): asserts path is string {
  if (!path || !isAbsolute(path) || !/\.exe$/iu.test(path)) throw new Error('请在异环游戏配置的「启动程序」中选择启动器 exe（NTELauncher 目录下）')
  if (basename(path).toLowerCase() === gameProcess.toLowerCase()) throw new Error('异环必须经启动器拉起，请在游戏配置的「启动程序」中选择 NTELauncher 下的启动器而不是 HTGame.exe')
}

/**
 * The game profile must start the launcher and name HTGame.exe as the game process, otherwise the host would borrow or track the launcher.
 * Returns the launcher path.
 */
export function validateGame(game: { launcher?: string; command?: string; windowExecutable?: string }) {
  if (game.launcher === 'starward') throw new Error('异环不支持经 Starward 启动，请将游戏配置的启动方式改为可执行文件')
  if (game.launcher === 'url') throw new Error('异环须由启动器带参数启动，请将游戏配置的启动方式改为可执行文件')
  validateLauncher(game.command)
  const exe = game.windowExecutable?.trim()
  if (!exe || basename(exe.replaceAll('\\', '/')).toLowerCase() !== gameProcess.toLowerCase()) throw new Error('请在异环游戏配置的「游戏进程」中填写 HTGame.exe')
  return game.command
}

/**
 * The launcher is single-instance: a resident one would only raise its old window and ignore /autoplay.
 * Stops every known launcher (and the configured one) in the run's own session and waits until they are gone.
 */
export async function stopLaunchers(launcher: string, signal: AbortSignal, logger: RunLogger, place: Place) {
  const launcherName = basename(launcher)
  const resident = launcherExes.filter(name => name.toLowerCase() !== launcherName.toLowerCase()).concat(launcherName)
  let found = false
  for (const name of resident) if (await stopProgram(name, undefined, signal, place)) found = true
  if (!found) return
  logger.info('检测到启动器已在运行，已关闭后重新静默拉起')
  const gone = await waitUntil(async () => !(await Promise.all(resident.map(name => programRunning(name, undefined, signal, place)))).some(Boolean), launcherExitTimeout, signal, 1000)
  if (!gone) throw new Error('无法确认启动器已退出，请手动关闭后重试')
}
