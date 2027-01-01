import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ManagedFiles } from '@auto-mas/plugin-sdk/server/adapters'
import type { PluginFiles } from '@auto-mas/plugin-sdk/server/files'
import type { Input } from '@auto-mas/plugin-sdk/server/ui'
import { type RunLogger } from '@auto-mas/plugin-sdk/server/logging'
import { dailyRequirements, type DailyRequirements } from './oknte-log.ts'

export type ConfigBase = 'native' | 'shared' | 'independent'
export const routineFile = 'DailyRoutineTask.json'
export const routineConfigsFile = 'DailyRoutineTaskConfigs.json'
const legacyFile = 'DailyTask.json'
const routineFiles = new Set([routineFile, routineConfigsFile])
const maxBytes = 2 * 1024 * 1024

const defaultRoutineItems = [['anomaly_pilgrimage', false], ['daily_anomaly', true], ['daily_anomaly_hunter', false], ['coffee', false],
  ['daily_claim', true], ['cinema_date', false], ['fountain', false], ['furniture', false], ['gift', false], ['store_purchase', false]] as const
const defaults: Record<string, Input> = {
  [routineFile]: { 'Routine Items': defaultRoutineItems.map(([id, enabled]) => ({ id, enabled })), 'Exit After Task': true },
  [routineConfigsFile]: {
    anomaly_pilgrimage: { 目标: [], 每周开始运行日: '周五', 轮换起始日期: '' },
    daily_anomaly: { 目标消耗体力: 180, 任务类型: '经验与甲硬币', 具体奖励目标: '角色经验', 异能材料序号: 1, 弧盘材料序号: 1, 空幕序号: 1, 循环模式: '停用', 循环序列: [] },
    daily_anomaly_hunter: { 目标消耗体力: 180, 追猎目标: '音霸魔王' },
  },
}

function record(value: unknown): value is Input { return Boolean(value) && typeof value === 'object' && !Array.isArray(value) }
const forbidden = new Set(['__proto__', 'constructor', 'prototype'])

// Not the SDK's overlay on purpose: the 体力任务 fields already drop empty values in routinePatch(), but the free-form
// 补充覆写 is raw OK-NTE JSON (also carried over verbatim from original plans), where '' and null are real values, e.g.
// 轮换起始日期: '' clears the rotation date. overlay would read those as "keep the template" and silently skip them.
function merge(base: Input, patch: Input): Input {
  const result: Input = { ...base }
  for (const [key, value] of Object.entries(patch)) {
    if (forbidden.has(key)) continue
    result[key] = record(value) && record(result[key]) ? merge(result[key], value) : structuredClone(value)
  }
  return result
}

// Routine overrides: the account's 体力任务 fields (plannable, so the host merges today's plan values first) become a patch
// of the two native routine files for one run.

/** Patches keyed by native file name. */
export type RoutinePatch = Record<string, Input>
export const zoneTypes = ['经验与甲硬币', '异能升级材料', '弧盘突破材料', '空幕']
export const zoneRewards = ['角色经验', '弧盘经验', '甲硬币']
export const zoneLoops = ['停用', '自动循环序号/目标', '自定义循环']
export const huntTargets = ['音霸魔王', '无首铁驭', '塞润尼缇', '黑之书', '海囚', '围巢鸟', '斑蝶']
export const anomalyModes = ['zone', 'hunt', 'none']
const weekdayNames = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

function whole(input: Input, key: string, label: string, min: number, max: number): number | undefined {
  const raw = input[key]
  if (raw === undefined || raw === null || raw === '') return undefined
  const value = typeof raw === 'string' ? Number(raw) : raw
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) throw new Error(`${label}需要在 ${min} 到 ${max} 之间`)
  return value
}

function oneOf(input: Input, key: string, label: string, values: string[]) {
  const raw = input[key]
  if (raw === undefined || raw === null || raw === '') return undefined
  if (typeof raw !== 'string' || !values.includes(raw)) throw new Error(`${label}无效`)
  return raw
}

export function validateRoutinePatch(value: unknown): RoutinePatch {
  if (!record(value)) throw new Error('补充覆写必须是 JSON 对象')
  const result: RoutinePatch = {}
  for (const [file, patch] of Object.entries(value)) {
    if (!routineFiles.has(file)) throw new Error('补充覆写仅支持 DailyRoutineTask.json 与 DailyRoutineTaskConfigs.json')
    if (!record(patch)) throw new Error(`补充覆写 ${file} 必须是对象`)
    if (JSON.stringify(patch).length > 64 * 1024) throw new Error('补充覆写过大')
    result[file] = patch
  }
  return result
}

function extraPatch(account: Input): RoutinePatch {
  const raw = account.routinePatch
  if (raw === undefined || raw === null || (typeof raw === 'string' && !raw.trim())) return {}
  if (typeof raw === 'string') {
    if (raw.length > 64 * 1024) throw new Error('补充覆写过大')
    try { return validateRoutinePatch(JSON.parse(raw)) } catch (error) {
      if (error instanceof SyntaxError) throw new Error('补充覆写不是有效的 JSON', { cause: error })
      throw error
    }
  }
  return validateRoutinePatch(raw)
}

/**
 * Builds the routine patch of one run from the (plan-merged) account values. Empty fields keep the native configuration.
 * `day` is the run's game day: OK-NTE decides 每周开始运行日 by the local calendar (exception plan.script-calendar), so an
 * explicit override is shifted when the game day is still Sunday but the local day is already Monday.
 */
export function routinePatch(account: Input, day?: { weekday: number }, now = new Date()): RoutinePatch | undefined {
  const routine: Input[] = []
  const anomaly = oneOf(account, 'anomaly', '体力任务', anomalyModes)
  if (anomaly) routine.push({ id: 'daily_anomaly', enabled: anomaly === 'zone' }, { id: 'daily_anomaly_hunter', enabled: anomaly === 'hunt' })
  const set = (target: Input, key: string, value: unknown) => { if (value !== undefined) target[key] = value }
  const zone: Input = {}
  set(zone, '目标消耗体力', whole(account, 'zoneStamina', '异象界域体力', 0, 1000))
  set(zone, '任务类型', oneOf(account, 'zoneType', '异象界域任务类型', zoneTypes))
  set(zone, '具体奖励目标', oneOf(account, 'zoneReward', '异象界域具体奖励目标', zoneRewards))
  set(zone, '异能材料序号', whole(account, 'zoneSkill', '异能材料序号', 1, 5))
  set(zone, '弧盘材料序号', whole(account, 'zoneDisc', '弧盘材料序号', 1, 5))
  set(zone, '空幕序号', whole(account, 'zoneCurtain', '空幕序号', 1, 6))
  set(zone, '循环模式', oneOf(account, 'zoneLoop', '异象界域循环模式', zoneLoops))
  const hunt: Input = {}
  set(hunt, '目标消耗体力', whole(account, 'huntStamina', '异象追猎体力', 0, 1000))
  set(hunt, '追猎目标', oneOf(account, 'huntTarget', '追猎目标', huntTargets))
  const configs: Input = {}
  if (Object.keys(zone).length) configs.daily_anomaly = zone
  if (Object.keys(hunt).length) configs.daily_anomaly_hunter = hunt
  const patch: RoutinePatch = {}
  if (routine.length) patch[routineFile] = { 'Routine Items': routine }
  if (Object.keys(configs).length) patch[routineConfigsFile] = configs
  // The free-form override is merged on top; its routine items add to the ones above.
  for (const [file, extra] of Object.entries(extraPatch(account))) {
    const items = file === routineFile && Array.isArray(patch[file]?.['Routine Items']) && Array.isArray(extra['Routine Items'])
      ? { 'Routine Items': [...patch[file]['Routine Items'] as unknown[], ...extra['Routine Items'] as unknown[]] } : {}
    patch[file] = { ...merge(patch[file] ?? {}, extra), ...items }
  }
  if (!Object.keys(patch).length) return undefined
  const weekly = patch[routineConfigsFile]?.anomaly_pilgrimage
  if (record(weekly) && weekly.每周开始运行日 !== undefined && day?.weekday === 0 && now.getDay() === 1) {
    patch[routineConfigsFile] = { ...patch[routineConfigsFile], anomaly_pilgrimage: { ...weekly, 每周开始运行日: weekdayNames[1] } }
  }
  return patch
}

function applyPatch(file: string, base: Input, patch: Input): Input {
  if (file === routineFile && Array.isArray(patch['Routine Items'])) {
    const overrides = new Map(patch['Routine Items'].filter((item): item is Input => record(item) && typeof item.id === 'string').map(item => [item.id as string, item]))
    const items = (Array.isArray(base['Routine Items']) ? base['Routine Items'] : []).map(item => {
      const id = record(item) ? item.id : undefined
      if (typeof id === 'string' && overrides.has(id)) {
        const override = overrides.get(id)!
        overrides.delete(id)
        return { ...(item as Input), ...override }
      }
      return item
    })
    return merge(base, { ...patch, 'Routine Items': [...items, ...overrides.values()] })
  }
  return merge(base, patch)
}

// Copy directories and the temporary hand-over into the native configuration directory.

const taskName = (name: string) => /^[^./\\:*?"<>|\u0000-\u001f][^/\\:*?"<>|\u0000-\u001f]*\.json$/iu.test(name) && name.trim() === name && name.length <= 160

export type CopyScope = { scriptId: string; accountId?: string }

export async function copyDirectory(files: PluginFiles, scope: CopyScope) {
  const parent = scope.accountId ? await files.account(scope.scriptId, scope.accountId) : await files.data('shared', scope.scriptId)
  const path = join(parent, 'configs')
  await mkdir(path, { recursive: true })
  const info = await lstat(path)
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error('配置副本目录无效')
  return path
}

async function plainFile(path: string) {
  const info = await lstat(path).catch(error => { if (error.code === 'ENOENT') return undefined; throw error })
  if (!info) return undefined
  if (info.isSymbolicLink() || !info.isFile()) throw new Error('配置目录含链接或特殊文件')
  if (info.size > maxBytes) throw new Error('配置文件超过大小限制')
  return readFile(path)
}

export async function listConfigFiles(directory: string, accept: (name: string) => boolean = taskName) {
  const entries = await readdir(directory, { withFileTypes: true }).catch(error => { if (error.code === 'ENOENT') return []; throw error })
  return entries.filter(entry => entry.isFile() && accept(entry.name)).map(entry => entry.name).sort()
}

async function atomicWrite(directory: string, name: string, content: Buffer) {
  const temp = join(directory, `.masc-${randomUUID()}.tmp`)
  await writeFile(temp, content, { flag: 'wx', mode: 0o600 })
  try { await rename(temp, join(directory, name)) }
  catch (error) { await unlink(temp).catch(() => {}); throw error }
}

export async function readConfigFile(directory: string, name: string) {
  if (!taskName(name)) throw new Error('配置文件名无效')
  const content = await plainFile(join(directory, name))
  if (!content) throw new Error('配置文件不存在')
  return content.toString('utf8')
}

export async function writeConfigFile(directory: string, name: string, text: string) {
  if (!taskName(name)) throw new Error('配置文件名无效')
  if (Buffer.byteLength(text) > maxBytes) throw new Error('配置文件超过大小限制')
  await mkdir(directory, { recursive: true })
  await atomicWrite(directory, name, Buffer.from(text, 'utf8'))
}

/** Copies the native task files into an empty copy. Returns how many files were copied. */
export async function seedCopy(nativeDir: string, copyDir: string, accept: (name: string) => boolean, overwrite = false) {
  if (!overwrite && (await listConfigFiles(copyDir, accept)).length) return 0
  let count = 0
  for (const name of await listConfigFiles(nativeDir, accept)) {
    const content = await plainFile(join(nativeDir, name))
    if (content) { await atomicWrite(copyDir, name, content); count++ }
  }
  return count
}

const held = new Set<string>()

/**
 * Puts the account's configuration into the native directory for one run through the host's managed session:
 * copied files are swapped in, the routine overrides are patched on top, and the host puts the originals back when the run ends.
 * `writeBack()` copies what OK-NTE changed during a successful run back into the copy it came from.
 */
export async function stage(files: ManagedFiles, input: { nativeDir: string; copyDir?: string; patch?: RoutinePatch; logger: RunLogger }) {
  const key = input.nativeDir.toLowerCase()
  if (held.has(key)) throw new Error('OK-NTE 配置目录正被另一个运行占用')
  held.add(key)
  try {
    if (input.copyDir && !(await listConfigFiles(input.copyDir)).length) {
      const copied = await seedCopy(input.nativeDir, input.copyDir, taskName)
      if (copied) input.logger.info(`配置副本为空，已从原生配置复制 ${copied} 个文件`)
    }
    const copied = input.copyDir ? await listConfigFiles(input.copyDir) : []
    for (const name of copied) await files.swap(join(input.nativeDir, name), join(input.copyDir!, name), { saveBack: false })
    for (const [name, patch] of Object.entries(input.patch ?? {})) {
      if (!taskName(name)) continue
      const current = await plainFile(join(input.nativeDir, name))
      const text = current?.toString('utf8').replace(/^\uFEFF/u, '')
      const base = text ? JSON.parse(text) as unknown : structuredClone(defaults[name] ?? {})
      if (!record(base)) throw new Error(`OK-NTE 配置 ${name} 必须是 JSON 对象`)
      const merged = applyPatch(name, base, patch)
      // Only the keys the overrides touch are managed; a missing file is created whole from the defaults.
      const keys = Object.keys(text ? patch : merged).filter(key => !forbidden.has(key))
      await files.patch(join(input.nativeDir, name), keys.map(key => [[key], merged[key]]), { create: true })
    }
    const read = async (name: string) => (await plainFile(join(input.nativeDir, name)))?.toString('utf8')
    const requirements: DailyRequirements = dailyRequirements(await read(routineFile), await read(legacyFile))
    input.logger.info(`已为本账号应用配置${input.copyDir ? '副本' : ''}${input.patch ? '与体力任务覆写' : ''}（运行结束后还原原生配置）`)
    return {
      requirements,
      async writeBack() {
        if (!input.copyDir || input.patch) return
        for (const name of copied) {
          const changed = await plainFile(join(input.nativeDir, name))
          if (!changed) continue
          try { JSON.parse(changed.toString('utf8').replace(/^\uFEFF/u, '')) } catch { continue }
          await atomicWrite(input.copyDir, name, changed)
        }
      },
      release() { held.delete(key) },
    }
  } catch (error) {
    held.delete(key)
    throw error
  }
}
