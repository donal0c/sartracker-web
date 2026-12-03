import { createRoot } from 'react-dom/client'
import './index.css'
// Loaded with the app, as it was before the dependency check became lazy:
// otherwise the map library (1 MB) is first run seconds after the window
// appears, blocking the renderer for 100 ms or more while the operator is
// already working [DON-402].
import 'maplibre-gl'
import { bootstrapAppRuntime } from './features/runtime/bootstrap-app-runtime'
import { installAppRuntimeTeardown } from './features/runtime/install-app-runtime-teardown'
import { RendererRoot } from './features/runtime/renderer-root'
import { applySavedTheme } from './lib/theme-preference'

applySavedTheme()
const runtimeBootstrapPromise = bootstrapAppRuntime()
installAppRuntimeTeardown({
  bootstrapPromise: runtimeBootstrapPromise,
})
void runtimeBootstrapPromise

createRoot(document.getElementById('root')!).render(<RendererRoot />)
