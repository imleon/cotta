import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createContext, type ReactNode, useContext, useMemo } from 'react'
import * as sameOriginApi from '../api'
import { type CottaApi, createCottaApi } from '../api'
import type { CottaTransport } from './transport'

/**
 * Everything a view needs to talk to one machine: its API bound to one transport, and its own query cache. Views inside
 * a scope never see another machine's responses — two scopes can show the same project path or session id side by
 * side, and a slow response always lands in the cache of the machine that was asked.
 */
export type MachineScope = {
  machineId: string
  api: CottaApi
  /** Absent only for the page's own daemon, which uses the application-wide cache. */
  queryClient?: QueryClient
}

/**
 * The page's own daemon (same origin) — the only machine the transitional web app talks to. It is the context default so
 * the single-machine app needs no wrapper; any view for another machine must be mounted inside a `MachineScopeProvider`.
 */
export const SAME_ORIGIN_MACHINE_ID = 'same-origin'
const sameOriginScope: MachineScope = { machineId: SAME_ORIGIN_MACHINE_ID, api: sameOriginApi }

const MachineScopeContext = createContext<MachineScope>(sameOriginScope)

export function createMachineScope(machineId: string, transport: CottaTransport): Required<MachineScope> {
  return { machineId, api: createCottaApi(transport), queryClient: new QueryClient() }
}

export function MachineScopeProvider({ scope, children }: { scope: MachineScope; children: ReactNode }) {
  const content = <MachineScopeContext.Provider value={scope}>{children}</MachineScopeContext.Provider>
  return scope.queryClient ? <QueryClientProvider client={scope.queryClient}>{content}</QueryClientProvider> : content
}

export function useMachineScope(): MachineScope {
  return useContext(MachineScopeContext)
}

/** The API of the machine this view belongs to. */
export function useMachineApi(): CottaApi {
  return useContext(MachineScopeContext).api
}

/** One session on one machine, as a key: two machines can hold the same session id. */
export function machineSessionKey(machineId: string, sessionId: string): string {
  return `${machineId}\0${sessionId}`
}

/** How a machine shows in the sidebar: usable, setting up or connecting, disconnected, or waiting for the user. */
export type MachineStatus = 'online' | 'connecting' | 'offline' | 'attention'

/** A machine the workbench lists. Only a machine with a scope (it has connected) has projects and panes. */
/** `detail`: more about it, shown on hover (a direct machine's address). */
export type WorkbenchMachine = { id: string; label: string; detail?: string; status: MachineStatus; scope: MachineScope | null }

export type MachineDirectory = {
  machines: readonly WorkbenchMachine[]
  /** Shows a machine that has no workbench yet (setup, pairing, reconnecting); absent when the host has none. */
  onOpenMachine?: (machineId: string) => void
  /** Starts adding a machine; absent when the host cannot add machines. */
  onAddMachine?: () => void
}

const MachineDirectoryContext = createContext<MachineDirectory | null>(null)

/**
 * Every machine the workbench can show. Each one with a scope gets its own sidebar section, and a pane mounts the
 * scope of the machine its tab names, so different machines sit side by side. The transitional web app provides none:
 * it knows only its own machine.
 */
export function MachineDirectoryProvider({ directory, children }: { directory: MachineDirectory; children: ReactNode }) {
  return <MachineDirectoryContext.Provider value={directory}>{children}</MachineDirectoryContext.Provider>
}

/** The machines provided above; without a provider, just the current machine. */
export function useMachineDirectory(): MachineDirectory {
  const directory = useContext(MachineDirectoryContext)
  const current = useContext(MachineScopeContext)
  return useMemo(() => directory ?? { machines: [{ id: current.machineId, label: 'This machine', status: 'online', scope: current }] }, [directory, current])
}

/** The scopes of every connected machine by id, always including the current machine's. */
export function useMachineScopes(): ReadonlyMap<string, MachineScope> {
  const { machines } = useMachineDirectory()
  const current = useContext(MachineScopeContext)
  return useMemo(() => {
    const byId = new Map(machines.flatMap((machine) => (machine.scope ? [[machine.id, machine.scope] as const] : [])))
    if (!byId.has(current.machineId)) byId.set(current.machineId, current)
    return byId
  }, [machines, current])
}
