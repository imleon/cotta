import { contextBridge, ipcRenderer } from 'electron'
import type { CottaDesktopBridge, LocalMachineState } from '../shared/local-machine.js'

// The page's only way to the host: a few named calls, no Node, no raw IPC.
const bridge: CottaDesktopBridge = {
  localMachineState: () => ipcRenderer.invoke('local-machine:state'),
  onLocalMachineState(listener) {
    const handler = (_event: unknown, state: LocalMachineState) => listener(state)
    ipcRenderer.on('local-machine:state', handler)
    return () => ipcRenderer.removeListener('local-machine:state', handler)
  },
  localMachineAction: (action) => ipcRenderer.invoke('local-machine:action', action),
  openExternal: (url) => ipcRenderer.invoke('open-external', url),
}

contextBridge.exposeInMainWorld('cottaDesktop', bridge)
