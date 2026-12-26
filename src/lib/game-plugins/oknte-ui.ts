import { join } from 'node:path'
import type { Context } from 'cordis'
import type { PluginFiles } from '@auto-mas/plugin-sdk/server/files'
import type { Runner, Script } from '@auto-mas/plugin-sdk/server/execution'
import type { ScriptManager } from '@auto-mas/plugin-sdk/server/script-manager'
import type { Component, Field, Input, UiRegistry } from '@auto-mas/plugin-sdk/server/ui'
import type { OptionContext } from '@auto-mas/plugin-sdk/server/option-sources'
import { requiredText } from '@auto-mas/plugin-sdk/server/native-program'
import { copyDirectory, listConfigFiles, readConfigFile, seedCopy, writeConfigFile } from './oknte-config.ts'
import { isTaskFile, oknteForm, okntePatch } from './oknte-settings.ts'

export function oknteConfigurationComponents(script: Script): Component[] {
  const fixed = { scriptId: script.id }
  const target: Field = { key: 'configTarget', label: '配置副本', kind: 'select', source: 'oknte.config.targets', sourceBy: 'scriptId', required: true,
    hint: '账号的「配置来源」选共享或独立时，运行前会把对应副本临时放入 OK-NTE 配置目录，运行后还原原生配置。' }
  const file: Field = { key: 'configFile', label: '任务配置', kind: 'select', source: 'oknte.config.files', sourceBy: 'configTarget', sourceInputs: ['scriptId'], required: true }
  return [
    { type: 'form', title: '编辑 OK-NTE 配置副本', action: 'oknte.config.edit', fixed, result: true, fields: [target, file,
      { key: 'configPatch', label: '配置项', kind: 'form', form: 'oknte.config.task-form', maxLength: 256 * 1024, sourceBy: 'configFile', sourceInputs: ['configTarget'], required: true, hint: '保存只修改所选副本，不改动 OK-NTE 的原生配置。' },
      { key: 'confirmed', label: '确认保存所选副本', kind: 'boolean' }], submitLabel: '保存配置副本' },
    { type: 'form', title: '用原生配置重置副本', action: 'oknte.config.seed', fixed, result: true, fields: [target,
      { key: 'confirmed', label: '确认用当前原生任务配置覆盖所选副本', kind: 'boolean' }], submitLabel: '重置配置副本' },
  ]
}

export function registerOkNteConfiguration(ctx: Context, files: PluginFiles) {
  ctx.inject(['mas.ui', 'mas.scripts', 'mas.runner'], scope => {
    const ui = scope.get('mas.ui') as UiRegistry
    const scripts = scope.get('mas.scripts') as ScriptManager
    const runner = scope.get('mas.runner') as Runner
    const script = (input: Input) => {
      const found = scripts.get(requiredText(input, 'scriptId', '托管 ID'))
      if (!found || found.adapter !== 'oknte') throw new Error('未找到对应的 OK-NTE 托管')
      return found
    }
    const installRoot = (input: Input) => {
      const { installationId } = script(input)
      const root = installationId && scripts.installation(installationId)?.path
      if (!root) throw new Error('请选择 OK-NTE 独立本体（在「脚本程序」页登记）')
      return root
    }
    const nativeDirectory = (input: Input) => join(installRoot(input), 'configs')
    // docs/contracts/isolation.md §2.6: an account's copy is locked while it runs, the shared copy while the script runs.
    const assertEditable = (input: Input) => {
      const target = requiredText(input, 'configTarget', '配置副本')
      return scripts.assertEditable(script(input).id, target.startsWith('account:') ? target.slice(8) : undefined)
    }
    // While a run is active the native folder holds swapped-in files, so copying from it takes the installation.
    const seedFromNative = async (input: Input, directory: string, overwrite = false) => {
      await assertEditable(input)
      const release = runner.claimInstallation(installRoot(input))
      try { return await seedCopy(nativeDirectory(input), directory, isTaskFile, overwrite) } finally { release() }
    }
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
    ui.formSource(scope, 'oknte.config.task-form', { kind: 'form', load: async input => {
      const directory = await targetDirectory(input)
      const name = requiredText(input, 'configFile', 'OK-NTE 配置文件')
      if (!isTaskFile(name)) throw new Error('请选择可编辑的 OK-NTE 任务配置')
      if (!(await listConfigFiles(directory, isTaskFile)).length) await seedFromNative(input, directory)
      return oknteForm(await readConfigFile(directory, name))
    } })
    ui.scope(scope, undefined, {}, {
      'oknte.config.edit': async input => {
        if (input.confirmed !== true) throw new Error('请确认保存所选配置副本')
        const directory = await targetDirectory(input)
        const name = requiredText(input, 'configFile', 'OK-NTE 配置文件')
        if (!isTaskFile(name)) throw new Error('请选择可编辑的 OK-NTE 任务配置')
        await assertEditable(input)
        if (!(await listConfigFiles(directory, isTaskFile)).length) await seedFromNative(input, directory)
        const before = await readConfigFile(directory, name)
        const updated = okntePatch(before, input)
        if (updated === before) return { message: '配置副本无变化' }
        await writeConfigFile(directory, name, updated)
        return { message: '配置副本已保存' }
      },
      'oknte.config.seed': async input => {
        if (input.confirmed !== true) throw new Error('请确认覆盖所选配置副本')
        const directory = await targetDirectory(input)
        const count = await seedFromNative(input, directory, true)
        if (!count) throw new Error('未找到可复制的原生任务配置，请先在 OK-NTE 中保存设置')
        return { message: `已复制 ${count} 个任务配置到副本` }
      },
    })
  })
}
