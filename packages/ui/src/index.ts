// Shared UI for Cotta's clients (the Web app now; Desktop next). Hosts provide a `WorkbenchHost` and import
// `@cotta/ui/styles.css` once.
export { AccessRequired } from './app/access-required'
export { AnonTurnDetail } from './app/anon-turn-detail'
export { AnonTurnShare } from './app/anon-turn-share'
export {
  createMachineScope,
  type MachineDirectory,
  MachineDirectoryProvider,
  type MachineScope,
  MachineScopeProvider,
  type MachineStatus,
  useMachineApi,
  type WorkbenchMachine,
} from './client/machine-scope'
export { createPrefixedTransport, type CottaTransport } from './client/transport'
export { browserHost, browserNavigation, type HostLocation, type HostNavigation, memoryNavigation, useWorkbenchHost, type WorkbenchHost, WorkbenchHostProvider } from './host/workbench-host'
export { WorkspaceShell } from './workbench'
