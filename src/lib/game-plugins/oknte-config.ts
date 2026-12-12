import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { CredentialVault, type EncryptedCredential } from '@auto-mas/plugin-sdk/server/community/vault'
import type { PluginFiles } from '@auto-mas/plugin-sdk/server/files'
import type { Input } from '@auto-mas/plugin-sdk/server/ui'
import { dailyRequirements, type DailyRequirements } from './oknte-log.ts'

export type ConfigBase = 'native' | 'shared' | 'independent'
export const routineFile = 'DailyRoutineTask.json'
export const routineConfigsFile = 'DailyRoutineTaskConfigs.json'
const legacyFile = 'DailyTask.json'
const planFiles = new Set([routineFile, routineConfigsFile])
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

function merge(base: Input, patch: Input): Input {
  const result: Input = { ...base }
  for (const [key, value] of Object.entries(patch)) {
    if (forbidden.has(key)) continue
    result[key] = record(value) && record(result[key]) ? merge(result[key], value) : structuredClone(value)
  }
  return result
}

// Plans: one patch per day slot, applied over the account's configuration for that run (tools/plan.py upstream).

export type PlanMode = 'ALL' | 'Weekly' | 'Rotate'
export type PlanSlot = Record<string, Input>
export type OkntePlan = { id: string; name: string; mode: PlanMode; rotateDays: number; slots: Record<string, PlanSlot> }
export const weekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const
export const slotKeys = ['ALL', ...weekdays.slice(1), 'Sunday', ...Array.from({ length: 31 }, (_, index) => `Day${index + 1}`)]
const weekdayNames = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

/** The game switches days at 05:00 Beijing time, which is midnight at UTC+3. */
function gameDay(now: Date) { return new Date(now.getTime() + 3 * 3600_000) }

export function currentSlot(plan: Pick<OkntePlan, 'mode' | 'rotateDays'>, now = new Date()) {
  if (plan.mode === 'ALL') return 'ALL'
  const day = gameDay(now)
  if (plan.mode === 'Weekly') return weekdays[day.getUTCDay()]
  const ordinal = Math.floor(day.getTime() / 86400_000) + 719163
  return `Day${ordinal % Math.max(1, plan.rotateDays) + 1}`
}

export function planPatch(plan: OkntePlan | undefined, now = new Date()): PlanSlot | undefined {
  if (!plan) return undefined
  const patch = plan.slots[currentSlot(plan, now)]
  if (!patch) return undefined
  const result = structuredClone(patch)
  const weekly = result[routineConfigsFile]?.anomaly_pilgrimage
  // Sunday in game time can already be Monday locally: only the explicit override is shifted.
  if (record(weekly) && weekly.每周开始运行日 !== undefined && gameDay(now).getUTCDay() === 0 && now.getDay() === 1) weekly.每周开始运行日 = weekdayNames[1]
  return result
}

export function validatePlanSlot(value: unknown): PlanSlot {
  if (!record(value)) throw new Error('计划配置必须是对象')
  const slot: PlanSlot = {}
  for (const [file, patch] of Object.entries(value)) {
    if (!planFiles.has(file)) throw new Error('日常计划仅支持日常任务配置')
    if (!record(patch)) throw new Error(`计划配置 ${file} 必须是对象`)
    if (JSON.stringify(patch).length > 64 * 1024) throw new Error('计划配置过大')
    slot[file] = patch
  }
  return slot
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

type Journal = { directory: string; files: Record<string, string | null> }
type JournalFile = { id: string; secret: EncryptedCredential }

const held = new Set<string>()

export function createHandoff(files: PluginFiles, vault: CredentialVault) {
  const journalDirectory = () => files.data('handoff')
  const journalId = (directory: string) => createHash('sha256').update(directory.toLowerCase()).digest('hex')

  async function restore(journal: Journal) {
    for (const [name, content] of Object.entries(journal.files)) {
      if (!taskName(name)) continue
      if (content === null) await unlink(join(journal.directory, name)).catch(error => { if (error.code !== 'ENOENT') throw error })
      else await atomicWrite(journal.directory, name, Buffer.from(content, 'base64'))
    }
  }

  async function recover(log?: (line: string) => void, mine?: string) {
    const directory = await journalDirectory()
    for (const name of await readdir(directory)) {
      if (!/^[0-9a-f]{64}\.json$/u.test(name)) continue
      const path = join(directory, name)
      try {
        const file = JSON.parse(await readFile(path, 'utf8')) as JournalFile
        const journal = JSON.parse(await vault.reveal(`oknte-handoff:${file.id}`, file.secret)) as Journal
        const owner = journal.directory.toLowerCase()
        if (held.has(owner) && owner !== mine) continue
        await restore(journal)
        log?.('已还原上次异常中断时未恢复的 OK-NTE 配置')
      } catch (error) {
        log?.(`无法还原上次运行遗留的 OK-NTE 配置: ${error instanceof Error ? error.message : String(error)}`)
        continue
      }
      await unlink(path).catch(() => {})
    }
  }

  /**
   * Puts the account's configuration into the native directory for one run. Close() puts the original files back,
   * optionally copying what OK-NTE changed during the run back into the copy it came from.
   */
  async function stage(input: { nativeDir: string; copyDir?: string; patch?: PlanSlot; log: (line: string) => void }) {
    const key = input.nativeDir.toLowerCase()
    if (held.has(key)) throw new Error('OK-NTE 配置目录正被另一个运行占用')
    held.add(key)
    let journal: Journal | undefined
    let journalPath: string | undefined
    try {
      await recover(input.log, key)
      await mkdir(input.nativeDir, { recursive: true })
      if (input.copyDir && !(await listConfigFiles(input.copyDir)).length) {
        const copied = await seedCopy(input.nativeDir, input.copyDir, taskName)
        if (copied) input.log(`配置副本为空，已从原生配置复制 ${copied} 个文件`)
      }
      const copied = input.copyDir ? await listConfigFiles(input.copyDir) : []
      const names = [...new Set([...copied, ...Object.keys(input.patch ?? {})])]
      const original: Journal['files'] = {}
      const staged = new Map<string, Buffer>()
      for (const name of names) {
        const current = await plainFile(join(input.nativeDir, name))
        original[name] = current ? current.toString('base64') : null
        let content = copied.includes(name) ? await plainFile(join(input.copyDir!, name)) : current
        const patch = input.patch?.[name]
        if (patch) {
          const text = content?.toString('utf8').replace(/^﻿/u, '')
          const base = text ? JSON.parse(text) as unknown : structuredClone(defaults[name] ?? {})
          if (!record(base)) throw new Error(`OK-NTE 配置 ${name} 必须是 JSON 对象`)
          content = Buffer.from(JSON.stringify(applyPatch(name, base, patch), null, 2) + '\n', 'utf8')
        }
        if (content) staged.set(name, content)
      }
      const id = journalId(input.nativeDir)
      const written: Journal = { directory: input.nativeDir, files: original }
      const file: JournalFile = { id, secret: await vault.seal(`oknte-handoff:${id}`, JSON.stringify(written)) }
      journalPath = join(await journalDirectory(), `${id}.json`)
      await writeFile(journalPath, JSON.stringify(file), { mode: 0o600 })
      journal = written
      for (const [name, content] of staged) await atomicWrite(input.nativeDir, name, content)
      const routine = staged.get(routineFile) ?? await plainFile(join(input.nativeDir, routineFile))
      const legacy = await plainFile(join(input.nativeDir, legacyFile))
      const requirements: DailyRequirements = dailyRequirements(routine?.toString('utf8'), legacy?.toString('utf8'))
      input.log(`已为本账号应用配置${input.copyDir ? '副本' : ''}${input.patch ? '与计划覆写' : ''}（运行结束后还原原生配置）`)
      let closed = false
      return {
        requirements,
        async close(writeBack: boolean) {
          if (closed) return
          closed = true
          try {
            if (writeBack && input.copyDir && !input.patch) {
              for (const name of copied) {
                const changed = await plainFile(join(input.nativeDir, name))
                if (!changed) continue
                try { JSON.parse(changed.toString('utf8').replace(/^﻿/u, '')) } catch { continue }
                await atomicWrite(input.copyDir, name, changed)
              }
            }
            await restore(written)
            await unlink(journalPath!).catch(() => {})
          } finally { held.delete(key) }
        },
      }
    } catch (error) {
      if (journal && journalPath) {
        await restore(journal).then(() => unlink(journalPath!)).catch(() => {})
      }
      held.delete(key)
      throw error
    }
  }

  return { recover, stage }
}
