import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { releaseUpdater, type InstallationProvider, type InstallationSnapshot } from '@auto-mas/plugin-sdk/server/environment'
import type { Input } from '@auto-mas/plugin-sdk/server/ui'
import { existingPath } from '@auto-mas/plugin-sdk/server/native-program'
import { runningUnder } from './oknte-game.ts'

/** OK-NTE 独立本体的脚本程序类型。 */
export const oknteKind = 'oknte'
const executable = 'ok-nte.exe'
const internal = '_internal'

type Folder = Pick<InstallationSnapshot, 'path'>

/** The program and folder of the selected script program. */
export async function oknteProgram(installation: Folder | undefined) {
  if (!installation?.path) throw new Error('请选择 OK-NTE 独立本体（在「脚本程序」页登记）')
  const command = await existingPath(join(installation.path, executable), 'OK-NTE 独立本体')
  return { command, installRoot: installation.path }
}

/** The script configuration with the program paths the launch reads. */
export async function withProgram(config: Input, installation: Folder | undefined): Promise<Input> {
  return { ...config, ...await oknteProgram(installation) }
}

/** ok-nte.exe has no version resource; the package lists its version next to its files. */
async function installedVersion(root: string) {
  const files: unknown = await readFile(join(root, 'pyappify-files.json'), 'utf8').then(text => JSON.parse(text.replace(/^\uFEFF/u, '')), () => undefined)
  const version = files && typeof files === 'object' ? (files as { version?: unknown }).version : undefined
  return typeof version === 'string' && version.trim() ? version.trim() : undefined
}

// Mirror酱 lists the standalone body as ok-nte-zip; ok-nte is the older launcher.
const mirrorchyan = { rid: 'ok-nte-zip' }
const github = { repository: 'BnanZ0/ok-nte', asset: (name: string) => /^ok-nte-win-x86_64-v.+-body\.zip$/iu.test(name) }

export const oknteProvider: InstallationProvider = {
  label: 'OK-NTE 独立本体', pathKind: 'directory', pathHint: '选择含 ok-nte.exe 和 _internal 的目录。',
  async inspect(path) {
    await existingPath(join(path, executable), 'ok-nte.exe')
    await existingPath(join(path, internal), 'OK-NTE 独立本体的 _internal 目录', true)
    return { name: 'OK-NTE', version: await installedVersion(path) }
  },
  catalog: [{ id: 'oknte', label: 'OK-NTE 独立本体', description: '异环自动化', mirrorchyan, github }],
  updater: releaseUpdater({
    mirrorchyan: () => mirrorchyan,
    github: () => github,
    preserve: ['configs', 'logs', 'screenshots'],
    requires: [executable, internal],
    async install(installation, artifact, context) {
      if (await runningUnder(installation.path, context.signal)) throw new Error('请先关闭正在运行的 OK-NTE')
      await context.installArchive(artifact.file, artifact.type)
    },
  }),
}
