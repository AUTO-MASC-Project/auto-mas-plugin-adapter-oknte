import { adapterFeature } from '@auto-mas/plugin-sdk/server/adapters'
import { CredentialVault } from '@auto-mas/plugin-sdk/server/community/vault'
import { pluginFiles } from '@auto-mas/plugin-sdk/server/files'
import type { FeatureRuntime } from '@auto-mas/plugin-sdk/server/features'
import { registerNativeConfiguration } from './shared/game-plugins/native-config.ts'
import { oknte, oknteNativeConfiguration } from './lib/game-plugins/oknte.ts'
import { createHandoff, copyDirectory } from './lib/game-plugins/oknte-config.ts'
import { runtime } from './lib/game-plugins/oknte-run.ts'
import { okntePatch, registerOkNteEditor } from './lib/game-plugins/oknte-settings.ts'
import { registerOkNteConfiguration } from './lib/game-plugins/oknte-ui.ts'

export default function createFeature({ dataDir }: FeatureRuntime) {
  return adapterFeature(oknte, { icon: new URL('./assets/oknte.png', import.meta.url),
    apply: ctx => {
      registerNativeConfiguration(ctx, dataDir, oknte.id, oknteNativeConfiguration, okntePatch)
      registerOkNteEditor(ctx, oknteNativeConfiguration)
      ctx.inject(['mas.files'], scope => {
        const files = pluginFiles(scope, oknte.id)
        scope.effect(() => {
          runtime.handoff = createHandoff(files, new CredentialVault(dataDir, 'plugin'))
          runtime.copyDirectory = target => copyDirectory(files, target)
          return () => { runtime.handoff = undefined; runtime.copyDirectory = undefined }
        })
        registerOkNteConfiguration(scope, files)
      })
    } })
}
