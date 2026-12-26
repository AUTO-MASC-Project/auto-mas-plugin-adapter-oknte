import { createHash } from 'node:crypto'
import { lstat, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from 'cordis'
import { changesRevision, formChanges, type FieldForm, type FormBlock } from '@auto-mas/plugin-sdk/server/field-forms'
import type { Script } from '@auto-mas/plugin-sdk/server/execution'
import type { InstallationSnapshot } from '@auto-mas/plugin-sdk/server/environment'
import type { ScriptManager } from '@auto-mas/plugin-sdk/server/script-manager'
import type { Component, Field, Input, UiRegistry } from '@auto-mas/plugin-sdk/server/ui'
import { readNativeConfigurationFile, type NativeConfigurationSource } from '@auto-mas/plugin-sdk/server/native-config'
import type { OptionContext } from '@auto-mas/plugin-sdk/server/option-sources'
import { requiredText } from '@auto-mas/plugin-sdk/server/native-program'

const framework = new Set(['_ok.json', 'app launcher.json', 'background audio routing.json', 'devices.json',
  'log_window.json', 'main_window.json', 'mcp server.json', 'notification.json', 'schedule_tasks_cache.json',
  'tasks_page.json', 'template_tab.json', 'workshop_catalog.json'])
const confidential = /password|pass(word|code)|token|secret|credential|cookie|session|e.?mail|phone|密码|账[号戶户]|手机|令牌|密钥|凭证/iu
const forbidden = new Set(['__proto__', 'constructor', 'prototype'])
const builtinRoutines: Record<string, string> = { anomaly_pilgrimage: '异象巡礼', daily_anomaly: '异象界域', daily_anomaly_hunter: '异象追猎',
  coffee: '一咖舍', daily_claim: '日常领取', cinema_date: '影院约会', fountain: '喷泉签到', furniture: '异象家具',
  gift: '羁遇赠礼', store_purchase: '商店购买' }

type Scalar = string | number | boolean
type Routine = { id: string; enabled: boolean }
type NativeField = { path: string[]; kind: 'scalar'; value: Scalar }
  | { path: string[]; kind: 'list'; value: Scalar[] }
  | { path: string[]; kind: 'routines'; value: (Routine & { label: string })[] }

function isScalar(value: unknown): value is Scalar {
  return typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))
}
function isRecord(value: unknown): value is Input { return Boolean(value) && typeof value === 'object' && !Array.isArray(value) }
function isRoutine(value: unknown): value is Routine {
  return isRecord(value) && typeof value.id === 'string' && typeof value.enabled === 'boolean'
}
export function isTaskFile(name: string) {
  const key = name.toLowerCase()
  return /^[^./\\:*?"<>|\u0000-\u001f][^/\\:*?"<>|\u0000-\u001f]*\.json$/iu.test(name) && name.trim() === name && name.length <= 160
    && !confidential.test(name) && !framework.has(key) && !key.endsWith('tab.json') && !key.startsWith('tasks_page_')
}
function parseConfig(text: string) {
  const content: unknown = JSON.parse(text.replace(/^\uFEFF/u, ''))
  if (!isRecord(content)) throw new Error('OK-NTE 配置必须是 JSON 对象')
  return content
}
function fieldList(data: Input) {
  const fields: NativeField[] = []
  function visit(object: Input, parent: string[]) {
    for (const [key, value] of Object.entries(object)) {
      if (fields.length >= 300) return
      if (forbidden.has(key) || confidential.test(key)) continue
      const path = [...parent, key]
      if (isScalar(value)) fields.push({ path, kind: 'scalar', value })
      else if (key === 'Routine Items' && Array.isArray(value) && value.length > 0 && value.length <= 80 && value.every(isRoutine)
        && new Set(value.map(item => item.id)).size === value.length) {
        fields.push({ path, kind: 'routines',
          value: value.map(({ id, enabled }) => ({ id, enabled, label: Object.hasOwn(builtinRoutines, id) ? builtinRoutines[id] : id })) })
      } else if (Array.isArray(value) && value.length <= 80 && value.every(isScalar)) {
        fields.push({ path, kind: 'list', value })
      } else if (isRecord(value) && path.length < 5) visit(value, path)
    }
  }
  visit(data, [])
  return fields
}
function revisionOf(text: string) { return createHash('sha256').update(text).digest('hex') }

/** Lists of names are edited as ordered choices; other lists, and empty ones whose item type is unknown, as JSON text. */
function namesOf(value: readonly Scalar[]) {
  return value.length > 0 && value.every(item => typeof item === 'string' && item.trim()) && new Set(value).size === value.length ? value as string[] : undefined
}
function formField(name: string, value: Scalar | Scalar[]): { field: Field; value: unknown } {
  const base = { key: name, label: name }
  if (Array.isArray(value)) {
    const names = namesOf(value)
    return names ? { field: { ...base, kind: 'multiselect', allowCustom: true, options: names.map(item => ({ label: item, value: item })) }, value: names }
      : { field: { ...base, kind: 'json', hint: '填写 JSON 列表。' }, value: JSON.stringify(value) }
  }
  if (typeof value === 'string') return { field: { ...base, kind: /[\r\n]/u.test(value) ? 'textarea' : 'text' }, value }
  return { field: { ...base, kind: typeof value === 'number' ? 'number' : 'boolean' }, value }
}

const routinesPrefix = 'routines:'
/**
 * The form of one configuration file. Every JSON object is a block of fields keyed by its path, every routine list a block
 * of tasks keyed by its path behind `routinesPrefix`.
 */
export function oknteForm(text: string): FieldForm {
  const blocks = new Map<string, FormBlock>()
  for (const field of fieldList(parseConfig(text))) {
    const parent = field.path.slice(0, -1)
    const name = field.path.at(-1)!
    if (field.kind === 'routines') {
      const key = routinesPrefix + JSON.stringify(field.path)
      blocks.set(key, { type: 'tasks', key, title: field.path.join(' / '), description: '拖动或用箭头调整顺序，关闭的任务不会执行。', items: field.value })
      continue
    }
    const key = JSON.stringify(parent)
    const block = blocks.get(key) ?? { type: 'fields', key, ...parent.length ? { title: parent.join(' / ') } : {}, fields: [], values: {} }
    if (block.type !== 'fields') continue
    const shown = formField(name, field.value)
    block.fields.push(shown.field)
    block.values![name] = shown.value
    blocks.set(key, block)
  }
  return { revision: revisionOf(text), reload: '重新读取配置',
    blocks: blocks.size ? [...blocks.values()] : [{ type: 'notice', text: '该文件没有可编辑字段。' }] }
}

/** The changed fields of a submitted form as paths and values. */
function submittedChanges(value: string): { path: unknown[]; value: unknown }[] {
  return Object.entries(formChanges(value)).flatMap(([key, change]) => {
    const routines = key.startsWith(routinesPrefix)
    const path: unknown = JSON.parse(routines ? key.slice(routinesPrefix.length) : key)
    if (!Array.isArray(path)) throw new Error('配置字段格式无效')
    if (routines) return [{ path, value: change }]
    if (!isRecord(change)) throw new Error('配置字段格式无效')
    return Object.entries(change).map(([name, next]) => ({ path: [...path, name], value: next }))
  })
}
function submittedList(value: unknown): unknown {
  if (typeof value !== 'string') return value
  try { return JSON.parse(value) } catch { return undefined }
}

export function okntePatch(before: string, input: Input) {
  if (typeof input.configPatch !== 'string' || input.configPatch.length > 256 * 1024) throw new Error('请选择并修改任务配置')
  if (changesRevision(input.configPatch) !== revisionOf(before)) throw new Error('OK-NTE 配置已变化，请刷新后重试')
  const changes = submittedChanges(input.configPatch)
  if (!changes.length || changes.length > 300) throw new Error('没有可保存的配置修改')
  const data = parseConfig(before)
  const fields = new Map(fieldList(data).map(field => [JSON.stringify(field.path), field]))
  for (const change of changes) {
    const key = JSON.stringify(change.path)
    const field = fields.get(key)
    if (!field) throw new Error('配置字段不存在、重复或不可编辑')
    fields.delete(key)
    const parent = field.path.slice(0, -1).reduce((object, name) => object[name] as Input, data)
    const name = field.path.at(-1)!
    const next = field.kind === 'list' ? submittedList(change.value) : change.value
    if (field.kind === 'scalar' && isScalar(next) && typeof next === typeof field.value) parent[name] = next
    else if (field.kind === 'list' && Array.isArray(next) && next.length <= 80 && next.every(isScalar)) parent[name] = next
    else if (field.kind === 'routines' && Array.isArray(next) && next.length === field.value.length && next.every(isRoutine)) {
      const current = new Map((parent[name] as Routine[]).map(item => [item.id, item]))
      if (new Set(next.map(item => item.id)).size !== current.size || next.some(item => !current.has(item.id))) throw new Error('任务列表项目已变化')
      parent[name] = next.map(item => ({ ...current.get(item.id), enabled: item.enabled }))
    } else throw new Error(`配置字段 ${field.path.join(' / ')} 的值无效`)
  }
  return JSON.stringify(data, null, 2) + '\n'
}

export function selectOkNteConfiguration(source: NativeConfigurationSource, input: Input): NativeConfigurationSource {
  if (input.configFile === undefined) return source
  const filename = requiredText(input, 'configFile', 'OK-NTE 配置文件')
  if (!isTaskFile(filename)) throw new Error('请选择可编辑的 OK-NTE 任务配置')
  return { ...source, file: filename, open: false }
}

export function oknteEditorComponents(script: Script): Component[] {
  const fixed = { scriptId: script.id }
  const file: Field = { key: 'configFile', label: '任务配置', kind: 'select', source: 'oknte.native.task-configs', sourceBy: 'scriptId', required: true }
  return [{ type: 'form', title: '编辑 OK-NTE 任务配置', action: 'oknte.native.edit', fixed, result: true,
    fields: [
      file,
      { key: 'configPatch', label: '配置项', kind: 'form', form: 'oknte.native.task-form', maxLength: 256 * 1024, sourceBy: 'configFile', required: true,
        hint: '保存会更新这个安装目录的原生配置，并创建文件备份。' },
      { key: 'confirmed', label: '确认保存所选原生配置', kind: 'boolean' },
    ], submitLabel: '保存任务配置' },
  { type: 'form', title: '恢复 OK-NTE 任务配置', action: 'oknte.native.restore', fixed, result: true,
    fields: [file, { key: 'backupId', label: '文件备份', kind: 'select', source: 'oknte.native.snapshots',
      sourceBy: 'configFile', sourceInputs: ['scriptId'], required: true },
    { key: 'confirmed', label: '确认覆盖所选原生配置', kind: 'boolean' }], submitLabel: '恢复任务配置' }]
}

export function registerOkNteEditor(ctx: Context, getSource: (installation: InstallationSnapshot | undefined) => Promise<NativeConfigurationSource>) {
  ctx.inject(['mas.ui', 'mas.scripts'], scope => {
    const ui = scope.get('mas.ui') as UiRegistry
    const scripts = scope.get('mas.scripts') as ScriptManager
    async function source(input: Input) {
      const script = scripts.get(requiredText(input, 'scriptId', '托管 ID'))
      if (!script || script.adapter !== 'oknte') throw new Error('未找到对应的 OK-NTE 托管')
      return getSource(script.installationId ? scripts.installation(script.installationId) : undefined)
    }
    // key, watch and resolve of one query share the resolved native directory of the script's program.
    const directories = new WeakMap<OptionContext, Promise<string>>()
    const nativeDirectory = (context: OptionContext) => {
      let directory = directories.get(context)
      if (!directory) {
        directory = getSource(context.installation).then(found => found.directory)
        directories.set(context, directory)
      }
      return directory
    }
    ui.optionSource(scope, 'oknte.native.task-configs', { adapter: 'oknte',
      cache: { key: nativeDirectory, watch: async context => [await nativeDirectory(context)] },
      async resolve(context) {
        const directory = await nativeDirectory(context)
        const info = await lstat(directory).catch(error => { if (error.code !== 'ENOENT') throw error })
        if (!info) return []
        if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('原生配置目录路径无效')
        return (await readdir(directory, { withFileTypes: true })).filter(entry => entry.isFile() && isTaskFile(entry.name))
          .map(entry => ({ label: entry.name, value: entry.name })).sort((a, b) => a.label.localeCompare(b.label))
      } })
    ui.formSource(scope, 'oknte.native.task-form', { kind: 'form', load: async input => {
      const config = selectOkNteConfiguration(await source(input), input)
      if (!config.file) throw new Error('请先选择 OK-NTE 配置文件')
      return oknteForm(await readNativeConfigurationFile({ ...config, file: config.file }))
    } })
  })
}
