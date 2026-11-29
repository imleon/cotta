import type { LocalMachineAction, LocalMachineState } from '../shared/local-machine'

type Props = { state: LocalMachineState; act: (action: LocalMachineAction) => void; openExternal: (url: string) => void }

/** One screen per setup step of the Cotta daemon on this Mac, with the step's action. */
export function MachineSetup({ state, act, openExternal }: Props) {
  return (
    <main className="desktop-setup">
      <section className="desktop-setup-card" aria-live="polite">
        <h1>Cotta on this Mac</h1>
        <Step state={state} act={act} openExternal={openExternal} />
      </section>
    </main>
  )
}

function Step({ state, act, openExternal }: Props) {
  switch (state.phase) {
    case 'checking':
      return <p className="muted">Looking for the Cotta daemon…</p>
    case 'not_installed':
      return (
        <>
          <p>The Cotta daemon runs your Claude Code sessions on this Mac. It is not installed yet.</p>
          {state.canInstall ? (
            <button type="button" onClick={() => act('install')}>
              Install
            </button>
          ) : (
            <p className="muted">
              Install it with <code>install.sh</code>, then retry.
            </p>
          )}
          <button type="button" className="secondary" onClick={() => act('retry')}>
            Retry
          </button>
        </>
      )
    case 'installing':
      return <p className="muted">Installing the Cotta daemon…</p>
    case 'not_running':
      return (
        <>
          <p>The Cotta daemon is installed but not running. Start it as your login service; it keeps running when this app is closed.</p>
          <button type="button" onClick={() => act('start')}>
            Start
          </button>
        </>
      )
    case 'starting':
      return <p className="muted">Starting the Cotta daemon…</p>
    case 'unregistered':
      return (
        <>
          <p>Register this Mac to your Cotta account. Your browser opens to confirm it.</p>
          <p className="muted mono">Machine fingerprint {state.fingerprint}</p>
          <button type="button" onClick={() => act('register')}>
            Register
          </button>
        </>
      )
    case 'registering':
      return (
        <>
          <p>Confirm this Mac in your browser{state.userCode ? ` with code ${state.userCode}` : ''}.</p>
          <p className="muted mono">Machine fingerprint {state.fingerprint}</p>
          {state.verificationUrl ? (
            <button type="button" className="secondary" onClick={() => openExternal(state.verificationUrl as string)}>
              Open the page again
            </button>
          ) : null}
          <button type="button" className="secondary" onClick={() => act('cancel_register')}>
            Cancel
          </button>
        </>
      )
    case 'pairing':
      return <p className="muted">Connecting this app to the daemon…</p>
    case 'ready':
      return <p className="muted">Connected.</p>
    case 'error':
      return (
        <>
          <p className="error">{state.message}</p>
          <button type="button" onClick={() => act('retry')}>
            Retry
          </button>
        </>
      )
  }
}
