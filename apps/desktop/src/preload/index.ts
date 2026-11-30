import { contextBridge, ipcRenderer } from 'electron'
import type { CloudAccountState, CottaDesktopBridge, MachineSummary } from '../shared/machines.js'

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
  machineVersion: () => ipcRenderer.invoke('app:machine-version'),
  cloudAccount: () => ipcRenderer.invoke('cloud:state'),
  onCloudAccount(listener) {
    const handler = (_event: unknown, state: CloudAccountState) => listener(state)
    ipcRenderer.on('cloud:changed', handler)
    return () => ipcRenderer.removeListener('cloud:changed', handler)
  },
  cloudSignIn: () => ipcRenderer.invoke('cloud:sign-in'),
  cancelCloudSignIn: () => ipcRenderer.invoke('cloud:cancel-sign-in'),
  cloudSignOut: () => ipcRenderer.invoke('cloud:sign-out'),
  cloudPreferences: () => ipcRenderer.invoke('cloud:preferences'),
  saveCloudPreferences: (preferences) => ipcRenderer.invoke('cloud:save-preferences', preferences),
}

contextBridge.exposeInMainWorld('cottaDesktop', bridge)
