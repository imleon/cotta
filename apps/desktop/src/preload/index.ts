import { contextBridge, ipcRenderer } from 'electron'
import type { CottaDesktopBridge, MachineSummary } from '../shared/machines.js'

// The page's only way to the host: a few named calls, no Node, no raw IPC.
const bridge: CottaDesktopBridge = {
  machines: () => ipcRenderer.invoke('machines:list'),
  onMachines(listener) {
    const handler = (_event: unknown, machines: MachineSummary[]) => listener(machines)
    ipcRenderer.on('machines:changed', handler)
    return () => ipcRenderer.removeListener('machines:changed', handler)
  },
  machineAction: (machineId, action) => ipcRenderer.invoke('machines:action', machineId, action),
  addSshMachine: (destination) => ipcRenderer.invoke('machines:add-ssh', destination),
  addDirectMachine: (address) => ipcRenderer.invoke('machines:add-direct', address),
  removeMachine: (machineId) => ipcRenderer.invoke('machines:remove', machineId),
  openExternal: (url) => ipcRenderer.invoke('open-external', url),
}

contextBridge.exposeInMainWorld('cottaDesktop', bridge)
