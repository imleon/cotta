import { type ReactNode, useEffect, useLayoutEffect, useRef } from 'react'
import { createPortal } from 'react-dom'

/**
 * Keeps content mounted while the layout around it changes shape. Each item renders once, through a portal, into a
 * DOM node that belongs to the item; wherever the layout currently wants the item, a `HostSlot` adopts that node.
 * A split that nests a pane, or a tab moved to another pane, then only moves DOM — React state, subscriptions and
 * connections (a Timeline, a draft, a terminal socket) survive. Moving DOM does not keep scroll offsets or focus.
 *
 * React events from the content bubble to where the portals are rendered, not through the slot's ancestors.
 */
export function useStableHosts(): StableHosts {
  const nodes = useRef(new Map<string, HTMLElement>())
  const hostsRef = useRef<StableHosts | null>(null)
  if (!hostsRef.current) {
    hostsRef.current = {
      node(id) {
        let node = nodes.current.get(id)
        if (!node) {
          node = document.createElement('div')
          node.className = 'stable-host'
          node.dataset.hostId = id
          nodes.current.set(id, node)
        }
        return node
      },
      prune(liveIds) {
        for (const [id, node] of nodes.current) {
          if (liveIds.has(id)) continue
          node.remove()
          nodes.current.delete(id)
        }
      },
    }
  }
  return hostsRef.current
}

export type StableHosts = {
  /** The item's own node, created on first use. */
  node: (id: string) => HTMLElement
  /** Drops the nodes of items that no longer exist. */
  prune: (liveIds: ReadonlySet<string>) => void
}

/**
 * Renders every item into its own node. Place it after the slots in the tree, so a slot has adopted its node before
 * the item's layout effects measure anything.
 */
export function StablePortals({ hosts, items }: { hosts: StableHosts; items: ReadonlyArray<{ id: string; content: ReactNode }> }) {
  const ids = items.map((item) => item.id).join('\n')
  // biome-ignore lint/correctness/useExhaustiveDependencies: ids stands for the item set
  useEffect(() => {
    hosts.prune(new Set(items.map((item) => item.id)))
  }, [hosts, ids])
  return <>{items.map((item) => createPortal(item.content, hosts.node(item.id), item.id))}</>
}

/** The place in the layout where an item currently shows. */
export function HostSlot({ hosts, id, className, hidden, focused }: { hosts: StableHosts; id: string; className?: string; hidden?: boolean; focused?: boolean }) {
  const ref = useRef<HTMLDivElement | null>(null)
  useLayoutEffect(() => {
    const slot = ref.current
    if (!slot) return
    const node = hosts.node(id)
    slot.appendChild(node)
    return () => {
      if (node.parentNode === slot) slot.removeChild(node)
    }
  }, [hosts, id])
  return <div ref={ref} className={className ? `host-slot ${className}` : 'host-slot'} hidden={hidden} data-focused={focused === undefined ? undefined : String(focused)} />
}
