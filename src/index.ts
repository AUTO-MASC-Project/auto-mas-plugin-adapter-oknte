import { adapterFeature } from '@auto-mas/plugin-sdk/server/adapters'
import { pluginFiles } from '@auto-mas/plugin-sdk/server/files'
import type { Environment } from '@auto-mas/plugin-sdk/server/environment'
import type { FeatureRuntime } from '@auto-mas/plugin-sdk/server/features'
import { registerNativeConfiguration } from '@auto-mas/plugin-sdk/server/native-config'
import { oknte, oknteNativeConfiguration } from './lib/game-plugins/oknte.ts'
import { oknteKind, oknteProvider } from './lib/game-plugins/oknte-program.ts'
import { copyDirectory } from './lib/game-plugins/oknte-config.ts'
import { runtime } from './lib/game-plugins/oknte-run.ts'
import { okntePatch, registerOkNteEditor } from './lib/game-plugins/oknte-settings.ts'
import { registerOkNteConfiguration } from './lib/game-plugins/oknte-ui.ts'

export default function createFeature({ dataDir }: FeatureRuntime) {
  return adapterFeature(oknte, { icon: new URL('./assets/oknte.png', import.meta.url),
    apply: ctx => {
      registerNativeConfiguration(ctx, dataDir, oknte.id, oknteNativeConfiguration, okntePatch)
      registerOkNteEditor(ctx, installation => oknteNativeConfiguration({}, {}, installation))
      ctx.inject(['mas.environment'], scope => {
        const environment = scope.get('mas.environment') as Environment
        scope.effect(() => environment.installations.register(oknteKind, oknteProvider))
      })
      ctx.inject(['mas.files'], scope => {
        const files = pluginFiles(scope, oknte.id)
        scope.effect(() => {
          runtime.copyDirectory = target => copyDirectory(files, target)
          return () => { runtime.copyDirectory = undefined }
        })
        registerOkNteConfiguration(scope, files)
      })
    } })
}
