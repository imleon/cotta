import type { DirectoryListing } from '@cotta/shared'
import { useQuery } from '@tanstack/react-query'
import { type FormEvent, useEffect, useId, useRef, useState } from 'react'
import { useMachineApi } from '../client/machine-scope'

/** `~/x` for a path under home, the path itself otherwise. */
export function displayPath(path: string, home: string): string {
  if (path === home) return '~'
  return path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path
}

/** What the user typed, as an absolute path: `~` is home, a relative path is taken from the folder shown. */
export function typedPath(value: string, current: string, home: string): string {
  const trimmed = value.trim()
  if (trimmed === '~' || trimmed === '') return home
  if (trimmed.startsWith('~/')) return `${home}/${trimmed.slice(2)}`
  if (trimmed.startsWith('/')) return trimmed
  return `${current === '/' ? '' : current}/${trimmed}`
}

/**
 * Chooses an existing folder on a machine to start a first session in (stage 4, P7). Lists only directories, starting
 * from home, as the daemon's OS user sees them; a folder the user cannot write to cannot be chosen.
 */
export function FolderPicker({ machineLabel, onPick, onClose }: { machineLabel: string | null; onPick: (folder: DirectoryListing) => void; onClose: () => void }) {
  const api = useMachineApi()
  const dialogRef = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  const [path, setPath] = useState<string | undefined>(undefined)
  const [showHidden, setShowHidden] = useState(false)
  const [typed, setTyped] = useState<string | null>(null)
  const listing = useQuery({ queryKey: ['directories', path ?? null], queryFn: () => api.listDirectory(path), retry: false, staleTime: 5_000 })
  // The last folder that listed, kept on screen while the next one loads or when it fails.
  const [shown, setShown] = useState<DirectoryListing | null>(null)
  useEffect(() => {
    if (listing.data) setShown(listing.data)
  }, [listing.data])

  useEffect(() => {
    const dialog = dialogRef.current
    if (dialog && !dialog.open) dialog.showModal?.()
  }, [])

  const go = (next: string) => {
    setTyped(null)
    setPath(next)
  }
  const submitTyped = (event: FormEvent) => {
    event.preventDefault()
    if (shown && typed !== null) go(typedPath(typed, shown.path, shown.home))
  }
  const directories = shown?.directories.filter((entry) => showHidden || !entry.hidden) ?? []
  const hiddenCount = (shown?.directories.length ?? 0) - (shown?.directories.filter((entry) => !entry.hidden).length ?? 0)

  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: the click closes on the backdrop; the keyboard closes with Escape (onCancel).
    <dialog
      ref={dialogRef}
      className="folder-picker-dialog"
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault()
        onClose()
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div className="folder-picker">
        <header className="folder-picker-header">
          <h2 id={titleId}>Start a session in a folder{machineLabel ? ` on ${machineLabel}` : ''}</h2>
          <button type="button" className="session-search-close" onClick={onClose} aria-label="Close">
            ×
          </button>
        </header>
        <form className="folder-picker-path" onSubmit={submitTyped}>
          <button type="button" className="folder-picker-up" onClick={() => shown?.parent && go(shown.parent)} disabled={!shown?.parent} aria-label="Up one folder" title="Up one folder">
            ↑
          </button>
          <input
            aria-label="Folder path"
            value={typed ?? (shown ? displayPath(shown.path, shown.home) : '')}
            onChange={(event) => setTyped(event.target.value)}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
          />
          <button type="submit" disabled={typed === null}>
            Go
          </button>
        </form>
        <div className="folder-picker-body">
          {listing.isError ? (
            <p className="error-text" role="status">
              {listing.error instanceof Error ? listing.error.message : 'Could not list the folder.'}
            </p>
          ) : null}
          {!shown && listing.isLoading ? <p className="muted">Loading…</p> : null}
          {shown && directories.length === 0 ? <p className="muted">No folders here.</p> : null}
          <ul className="folder-picker-list" aria-label="Folders" aria-busy={listing.isFetching}>
            {directories.map((entry) => (
              <li key={entry.path}>
                <button type="button" className="folder-picker-entry" data-hidden={entry.hidden ? 'true' : undefined} onClick={() => go(entry.path)}>
                  <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                    <path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h3l1.5 1.5h4.5A1.5 1.5 0 0 1 14 6v5.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5z" />
                  </svg>
                  <span>{entry.name}</span>
                </button>
              </li>
            ))}
          </ul>
          {shown?.truncated ? <p className="muted">Only the first folders are shown; type a path to go further.</p> : null}
        </div>
        <footer className="folder-picker-footer">
          <label className="folder-picker-hidden">
            <input type="checkbox" checked={showHidden} onChange={(event) => setShowHidden(event.target.checked)} />
            Show hidden folders{hiddenCount ? ` (${hiddenCount})` : ''}
          </label>
          {shown && !shown.usable ? <span className="muted">You cannot write to this folder.</span> : null}
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="primary" disabled={!shown?.usable || listing.isFetching} onClick={() => shown && onPick(shown)}>
            Start here
          </button>
        </footer>
      </div>
    </dialog>
  )
}
