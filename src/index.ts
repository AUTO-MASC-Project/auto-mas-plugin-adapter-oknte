import { adapterFeature } from '@auto-mas/plugin-sdk/server/adapters'
import type { FeatureRuntime } from '@auto-mas/plugin-sdk/server/features'
import { registerNativeConfiguration } from './shared/game-plugins/native-config.ts'
import { oknte, oknteNativeConfiguration } from './lib/game-plugins/oknte.ts'
import { okntePatch, registerOkNteEditor } from './lib/game-plugins/oknte-settings.ts'

export default function createFeature({ dataDir }: FeatureRuntime) {
  return adapterFeature(oknte, { icon: new URL('./assets/oknte.png', import.meta.url),
    apply: ctx => {
      registerNativeConfiguration(ctx, dataDir, oknte.id, oknteNativeConfiguration, okntePatch)
      registerOkNteEditor(ctx, oknteNativeConfiguration)
    } })
}
