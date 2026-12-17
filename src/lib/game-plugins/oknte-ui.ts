import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { Context } from 'cordis'
import type { PluginFiles } from '@auto-mas/plugin-sdk/server/files'
import { store } from '@auto-mas/plugin-sdk/server/features'
import type { Script } from '@auto-mas/plugin-sdk/server/execution'
import type { ScriptManager } from '@auto-mas/plugin-sdk/server/script-manager'
import type { Component, Field, Input, UiRegistry } from '@auto-mas/plugin-sdk/server/ui'
import type { OptionContext } from '@auto-mas/plugin-sdk/server/option-sources'
import { optionalText, requiredText } from '../../shared/game-plugins/native.ts'
import {
  copyDirectory, listConfigFiles, readConfigFile, routineConfigsFile, routineFile, seedCopy, slotKeys, validatePlanSlot, writeConfigFile,
  type OkntePlan, type PlanMode, type PlanSlot,
} from './oknte-config.ts'
import { isTaskFile, oknteFields, okntePatch } from './oknte-settings.ts'

const collection = 'oknte-plans'
type Plans = { list(): OkntePlan[]; get(id: string): OkntePlan | undefined }

/** Plan storage shared between the run (read) and the editor (write). Filled when the storage service is available. */
export const planStorage: { current?: ReturnType<typeof store> } = {}
export const plans: Plans = {
  list: () => planStorage.current?.list<OkntePlan>(collection) ?? [],
  get: id => planStorage.current?.get<OkntePlan>(collection, id),
}

const slotLabels: Record<string, string> = { ALL: '每天（ALL）', Monday: '周一', Tuesday: '周二', Wednesday: '周三', Thursday: '周四', Friday: '周五', Saturday: '周六', Sunday: '周日' }
const slotLabel = (key: string) => slotLabels[key] ?? key.replace(/^Day/u, '第 ') + (key.startsWith('Day') ? ' 天' : '')
const modeLabels: Record<PlanMode, string> = { ALL: '每天相同', Weekly: '按星期', Rotate: '多天轮换' }
const zoneTypes = ['经验与甲硬币', '异能升级材料', '弧盘突破材料', '空幕']
const rewards = ['角色经验', '弧盘经验', '甲硬币']
const loopModes = ['停用', '自动循环序号/目标', '自定义循环']
const hunts = ['音霸魔王', '无首铁驭', '塞润尼缇', '黑之书', '海囚', '围巢鸟', '斑蝶']
const choose = (values: string[]) => [{ value: '', label: '沿用账号配置' }, ...values.map(value => ({ value, label: value }))]

function whole(input: Input, key: string, label: string, min: number, max: number): number | undefined {
  const raw = input[key]
  if (raw === undefined || raw === null || raw === '') return undefined
  const value = typeof raw === 'string' ? Number(raw) : raw
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) throw new Error(`${label}需要在 ${min} 到 ${max} 之间`)
  return value
}

function oneOf(input: Input, key: string, label: string, values: string[]) {
  const value = optionalText(input, key)
  if (!value) return undefined
  if (!values.includes(value)) throw new Error(`${label}无效`)
  return value
}

/** Turns the plan form into the patch of one day slot. Empty fields inherit the account configuration. */
export function slotFromInput(input: Input): PlanSlot {
  const routine: Record<string, unknown>[] = []
  const anomaly = optionalText(input, 'anomaly')
  if (anomaly) {
    if (!['zone', 'hunt', 'none'].includes(anomaly)) throw new Error('请选择有效的体力任务')
    routine.push({ id: 'daily_anomaly', enabled: anomaly === 'zone' }, { id: 'daily_anomaly_hunter', enabled: anomaly === 'hunt' })
  }
  const zone: Input = {}
  const set = (target: Input, key: string, value: unknown) => { if (value !== undefined) target[key] = value }
  set(zone, '目标消耗体力', whole(input, 'zoneStamina', '异象界域体力', 0, 1000))
  set(zone, '任务类型', oneOf(input, 'zoneType', '任务类型', zoneTypes))
  set(zone, '具体奖励目标', oneOf(input, 'zoneReward', '具体奖励目标', rewards))
  set(zone, '异能材料序号', whole(input, 'zoneSkill', '异能材料序号', 1, 5))
  set(zone, '弧盘材料序号', whole(input, 'zoneDisc', '弧盘材料序号', 1, 5))
  set(zone, '空幕序号', whole(input, 'zoneCurtain', '空幕序号', 1, 6))
  set(zone, '循环模式', oneOf(input, 'zoneLoop', '循环模式', loopModes))
  const hunt: Input = {}
  set(hunt, '目标消耗体力', whole(input, 'huntStamina', '异象追猎体力', 0, 1000))
  set(hunt, '追猎目标', oneOf(input, 'huntTarget', '追猎目标', hunts))
  const configs: Input = {}
  if (Object.keys(zone).length) configs.daily_anomaly = zone
  if (Object.keys(hunt).length) configs.daily_anomaly_hunter = hunt
  const slot: PlanSlot = {}
  if (routine.length) slot[routineFile] = { 'Routine Items': routine }
  if (Object.keys(configs).length) slot[routineConfigsFile] = configs
  const extra = optionalText(input, 'extra')
  if (extra) {
    if (extra.length > 64 * 1024) throw new Error('补充覆写过大')
    let parsed: unknown
    try { parsed = JSON.parse(extra) } catch (error) { throw new Error('补充覆写不是有效的 JSON', { cause: error }) }
    for (const [file, patch] of Object.entries(validatePlanSlot(parsed))) {
      slot[file] = { ...slot[file], ...patch, ...(file === routineFile && slot[file]?.['Routine Items'] && patch['Routine Items'] ? { 'Routine Items': [...slot[file]['Routine Items'] as unknown[], ...patch['Routine Items'] as unknown[]] } : {}) }
    }
  }
  return validatePlanSlot(slot)
}

function summary(plan: OkntePlan) {
  const days = Object.keys(plan.slots)
  return days.length ? days.sort((a, b) => slotKeys.indexOf(a) - slotKeys.indexOf(b)).map(slotLabel).join('、') : '尚未设置覆写'
}

export function oknteConfigurationComponents(script: Script): Component[] {
  const fixed = { scriptId: script.id }
  const target: Field = { key: 'configTarget', label: '配置副本', kind: 'select', source: 'oknte.config.targets', sourceBy: 'scriptId', required: true,
    hint: '账号的「配置来源」选共享或独立时，运行前会把对应副本临时放入 OK-NTE 配置目录，运行后还原原生配置。' }
  const file: Field = { key: 'configFile', label: '任务配置', kind: 'select', source: 'oknte.config.files', sourceBy: 'configTarget', sourceInputs: ['scriptId'], required: true }
  return [
    { type: 'form', title: '编辑 OK-NTE 配置副本', action: 'oknte.config.edit', fixed, result: true, fields: [target, file,
      { key: 'configPatch', label: '配置项', kind: 'textarea', editor: 'oknte-config-editor', maxLength: 256 * 1024, sourceBy: 'configFile', required: true, hint: '保存只修改所选副本，不改动 OK-NTE 的原生配置。' },
      { key: 'confirmed', label: '确认保存所选副本', kind: 'boolean' }], submitLabel: '保存配置副本' },
    { type: 'form', title: '用原生配置重置副本', action: 'oknte.config.seed', fixed, result: true, fields: [target,
      { key: 'confirmed', label: '确认用当前原生任务配置覆盖所选副本', kind: 'boolean' }], submitLabel: '重置配置副本' },
    { type: 'table', title: 'OK-NTE 计划表', query: 'oknte.plan.table',
      columns: [{ key: 'name', label: '名称' }, { key: 'mode', label: '模式' }, { key: 'slots', label: '已设置覆写' }] },
    { type: 'form', title: '编辑计划表（按天覆写日常配置）', action: 'oknte.plan.save', fixed, result: true, fields: [
      { key: 'planId', label: '计划表', kind: 'select', options: [{ value: '', label: '新建计划表' }], source: 'oknte.plans', hint: '留空则新建。账号在「计划表」中选择后，每次运行按北京时间 05:00 切日选择当天的覆写。' },
      { key: 'name', label: '计划表名称', maxLength: 60, hint: '新建时必填；留空则保持原名称。' },
      { key: 'mode', label: '计划模式', kind: 'select', options: (Object.keys(modeLabels) as PlanMode[]).map(value => ({ value, label: modeLabels[value] })), default: 'Weekly' },
      { key: 'rotateDays', label: '轮换天数', kind: 'number', default: 7, min: 1, max: 31, step: 1, visibleWhen: { key: 'mode', equals: 'Rotate' } },
      { key: 'slot', label: '要编辑的日期', kind: 'select', required: true, options: slotKeys.map(value => ({ value, label: slotLabel(value) })), default: 'ALL',
        hint: '每天相同模式用「每天」；按星期用周一至周日；轮换模式用第 N 天。保存会替换该日期的覆写，留空的项沿用账号配置。' },
      { key: 'anomaly', label: '体力任务', kind: 'select', options: choose([]).concat([{ value: 'zone', label: '只做异象界域' }, { value: 'hunt', label: '只做异象追猎' }, { value: 'none', label: '都不做' }]) },
      { key: 'zoneStamina', label: '异象界域 目标消耗体力', kind: 'number', min: 0, max: 1000, step: 1 },
      { key: 'zoneType', label: '异象界域 任务类型', kind: 'select', options: choose(zoneTypes) },
      { key: 'zoneReward', label: '异象界域 具体奖励目标', kind: 'select', options: choose(rewards) },
      { key: 'zoneSkill', label: '异能材料序号（1-5）', kind: 'number', min: 1, max: 5, step: 1 },
      { key: 'zoneDisc', label: '弧盘材料序号（1-5）', kind: 'number', min: 1, max: 5, step: 1 },
      { key: 'zoneCurtain', label: '空幕序号（1-6）', kind: 'number', min: 1, max: 6, step: 1 },
      { key: 'zoneLoop', label: '异象界域 循环模式', kind: 'select', options: choose(loopModes) },
      { key: 'huntStamina', label: '异象追猎 目标消耗体力', kind: 'number', min: 0, max: 1000, step: 1 },
      { key: 'huntTarget', label: '追猎目标', kind: 'select', options: choose(hunts) },
      { key: 'extra', label: '补充覆写（JSON，可选）', kind: 'textarea', maxLength: 64 * 1024, hint: '形如 {"DailyRoutineTaskConfigs.json": {"coffee": {"模式": "自动化"}}}，只允许日常任务两个文件。' },
      { key: 'clear', label: '清除该日期的覆写', kind: 'boolean' },
    ], submitLabel: '保存计划表' },
    { type: 'form', title: '删除计划表', action: 'oknte.plan.delete', fixed, result: true, fields: [
      { key: 'planId', label: '计划表', kind: 'select', source: 'oknte.plans', required: true },
      { key: 'confirmed', label: '确认删除（已选用它的账号将不再覆写）', kind: 'boolean' }], submitLabel: '删除计划表' },
  ]
}

export function registerOkNteConfiguration(ctx: Context, files: PluginFiles) {
  ctx.inject(['mas.storage-core'], scope => {
    scope.effect(() => {
      planStorage.current = store(scope)
      return () => { planStorage.current = undefined }
    })
  })
  ctx.inject(['mas.ui', 'mas.scripts', 'mas.storage-core'], scope => {
    const ui = scope.get('mas.ui') as UiRegistry
    const scripts = scope.get('mas.scripts') as ScriptManager
    const db = store(scope)
    const script = (input: Input) => {
      const found = scripts.get(requiredText(input, 'scriptId', '托管 ID'))
      if (!found || found.adapter !== 'oknte') throw new Error('未找到对应的 OK-NTE 托管')
      return found
    }
    const nativeDirectory = (input: Input) => join(requiredText(script(input).adapterConfig as Input ?? {}, 'installRoot', 'OK-NTE 目录'), 'configs')
    const targetDirectory = async (input: Input) => {
      const found = script(input)
      const target = requiredText(input, 'configTarget', '配置副本')
      if (target === 'shared') return copyDirectory(files, { scriptId: found.id })
      const accountId = target.startsWith('account:') ? target.slice(8) : ''
      const account = accountId ? scripts.getAccount(accountId) : undefined
      if (!account || account.scriptId !== found.id) throw new Error('未找到对应账号')
      return copyDirectory(files, { scriptId: found.id, accountId })
    }
    ui.optionSource(scope, 'oknte.config.targets', { adapter: 'oknte', cache: false,
      resolve: context => [{ value: 'shared', label: '共享配置副本（配置来源选「共享」的账号共用）' },
        ...scripts.listAccounts(script(context.values).id).map(account => ({ value: `account:${account.id}`, label: `独立副本：${account.name}` }))] })
    // The copy and the native folder are both listed: an empty copy is seeded from the native files on first use.
    const copyFolders = async (context: OptionContext) => [await targetDirectory(context.values), nativeDirectory(context.values)]
    ui.optionSource(scope, 'oknte.config.files', { adapter: 'oknte',
      cache: { key: async context => JSON.stringify(await copyFolders(context)), watch: copyFolders },
      async resolve(context) {
        const [directory, native] = await copyFolders(context)
        let names = await listConfigFiles(directory, isTaskFile)
        if (!names.length) names = await listConfigFiles(native, isTaskFile)
        return names.map(name => ({ label: name, value: name }))
      } })
    // Only real plans; "不使用计划表" and "新建计划表" are static options of the fields using this source.
    ui.optionSource(scope, 'oknte.plans', { adapter: 'oknte', cache: false,
      resolve: () => plans.list().map(plan => ({ value: plan.id, label: plan.name })) })
    ui.scope(scope, undefined, {
      'oknte.config.fields': async input => {
        const directory = await targetDirectory(input)
        const name = requiredText(input, 'configFile', 'OK-NTE 配置文件')
        if (!isTaskFile(name)) throw new Error('请选择可编辑的 OK-NTE 任务配置')
        if (!(await listConfigFiles(directory, isTaskFile)).length) await seedCopy(nativeDirectory(input), directory, isTaskFile)
        return oknteFields(await readConfigFile(directory, name))
      },
      'oknte.plan.table': () => plans.list().map(plan => ({ id: plan.id, name: plan.name,
        mode: modeLabels[plan.mode] + (plan.mode === 'Rotate' ? `（${plan.rotateDays} 天）` : ''), slots: summary(plan) })),
    }, {
      'oknte.config.edit': async input => {
        if (input.confirmed !== true) throw new Error('请确认保存所选配置副本')
        const directory = await targetDirectory(input)
        const name = requiredText(input, 'configFile', 'OK-NTE 配置文件')
        if (!isTaskFile(name)) throw new Error('请选择可编辑的 OK-NTE 任务配置')
        if (!(await listConfigFiles(directory, isTaskFile)).length) await seedCopy(nativeDirectory(input), directory, isTaskFile)
        const before = await readConfigFile(directory, name)
        const updated = okntePatch(before, input)
        if (updated === before) return { message: '配置副本无变化' }
        await writeConfigFile(directory, name, updated)
        return { message: '配置副本已保存' }
      },
      'oknte.config.seed': async input => {
        if (input.confirmed !== true) throw new Error('请确认覆盖所选配置副本')
        const directory = await targetDirectory(input)
        const count = await seedCopy(nativeDirectory(input), directory, isTaskFile, true)
        if (!count) throw new Error('未找到可复制的原生任务配置，请先在 OK-NTE 中保存设置')
        return { message: `已复制 ${count} 个任务配置到副本` }
      },
      'oknte.plan.save': async input => {
        const found = script(input)
        void found
        const planId = optionalText(input, 'planId')
        const existing = planId ? plans.get(planId) : undefined
        if (planId && !existing) throw new Error('计划表不存在')
        const name = optionalText(input, 'name') || existing?.name
        if (!name || name.length > 60) throw new Error('请填写不超过 60 字的计划表名称')
        const mode = optionalText(input, 'mode') || existing?.mode || 'Weekly'
        if (!(mode in modeLabels)) throw new Error('计划模式无效')
        const rotateDays = whole(input, 'rotateDays', '轮换天数', 1, 31) ?? existing?.rotateDays ?? 7
        const slot = requiredText(input, 'slot', '要编辑的日期')
        if (!slotKeys.includes(slot)) throw new Error('日期无效')
        const slots = { ...existing?.slots }
        if (input.clear === true) delete slots[slot]
        else {
          const next = slotFromInput(input)
          if (Object.keys(next).length) slots[slot] = next
          else delete slots[slot]
        }
        const saved = db.put<OkntePlan>(collection, { id: existing?.id ?? randomUUID(), name, mode: mode as PlanMode, rotateDays, slots })
        return { message: '计划表已保存', 计划表: saved.name, 已设置覆写: summary(saved) }
      },
      'oknte.plan.delete': input => {
        if (input.confirmed !== true) throw new Error('请确认删除计划表')
        const planId = optionalText(input, 'planId') || optionalText(input, 'id')
        if (!planId || !plans.get(planId)) throw new Error('计划表不存在')
        db.remove(collection, planId)
        return { message: '计划表已删除' }
      },
    })
  })
}
