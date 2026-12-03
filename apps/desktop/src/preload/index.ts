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
  machineVersion: (fresh?: boolean) => ipcRenderer.invoke('app:machine-version', fresh === true),
  newerApp: () => ipcRenderer.invoke('app:newer-app'),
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
  openMachineSocket(machineId, path, handlers) {
    const { port1, port2 } = new MessageChannel()
    ipcRenderer.postMessage('machines:socket', { machineId, path }, [port2])
    let closed = false
    port1.onmessage = (event) => {
      const message = event.data as { type: string; data?: string | ArrayBuffer; code?: number; reason?: string }
      if (message.type === 'open') handlers.onOpen()
      else if (message.type === 'message' && message.data !== undefined) handlers.onMessage(message.data)
      else if (message.type === 'close' && !closed) {
        closed = true
        port1.close()
        handlers.onClose(message.code ?? 1006, message.reason ?? '')
      }
    }
    return {
      send: (data) => {
        if (!closed) port1.postMessage({ type: 'send', data: String(data) })
      },
      close: () => {
        if (closed) return
        closed = true
        port1.postMessage({ type: 'close' })
        port1.close()
      },
    }
  },
}

contextBridge.exposeInMainWorld('cottaDesktop', bridge)
