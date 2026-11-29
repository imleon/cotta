import { type FormEvent, useState } from 'react'
import type { MachineAction, MachineState, MachineSummary } from '../shared/machines'

type Props = { machine: MachineSummary; act: (action: MachineAction) => void; remove: () => void; openExternal: (url: string) => void }

/** One screen per setup step of a machine's Cotta daemon, with the step's action. */
export function MachineSetup({ machine, act, remove, openExternal }: Props) {
  const name = machine.kind === 'local' ? 'this Mac' : machine.label
  return (
    <main className="desktop-setup">
      <section className="desktop-setup-card" aria-live="polite">
        <h1>Cotta on {machine.kind === 'local' ? 'this Mac' : <span className="mono-title">{machine.label}</span>}</h1>
        <Step state={machine.state} name={name} remote={machine.kind === 'ssh'} act={act} openExternal={openExternal} />
        {machine.kind === 'ssh' ? (
          <button type="button" className="link" onClick={remove}>
            Remove this machine from Cotta
          </button>
        ) : null}
      </section>
    </main>
  )
}

function Step({ state, name, remote, act, openExternal }: { state: MachineState; name: string; remote: boolean; act: Props['act']; openExternal: Props['openExternal'] }) {
  switch (state.phase) {
    case 'checking':
      return <p className="muted">{remote ? `Connecting to ${name} over SSH…` : 'Looking for the Cotta daemon…'}</p>
    case 'host_unknown':
      return (
        <>
          <p>This is the first SSH connection to {name}. Check that its host key is the one below before trusting it.</p>
          <ul className="mono fingerprints">
            {state.fingerprints.map((fingerprint) => (
              <li key={fingerprint}>{fingerprint}</li>
            ))}
          </ul>
          <p className="muted">
            On the machine, <code>ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub</code> prints its fingerprint.
          </p>
          <button type="button" onClick={() => act('trust_host')}>
            Trust and connect
          </button>
        </>
      )
    case 'not_installed':
      return (
        <>
          <p>The Cotta daemon runs your Claude Code sessions on {name}. It is not installed yet.</p>
          {state.canInstall ? (
            <>
              <p className="muted">
                Installing runs <code>install.sh</code> {remote ? `on ${name}` : 'here'}: it downloads the matching release from GitHub into <code>~/.cotta</code>
                {remote ? ' (needs curl or wget, and tar)' : ''}.
              </p>
              <button type="button" onClick={() => act('install')}>
                Install
              </button>
            </>
          ) : null}
          {state.command ? (
            <>
              <p className="muted">Or run this on {name} yourself (for example when it needs a proxy to reach GitHub), then Retry:</p>
              <CopyableCommand command={state.command} />
            </>
          ) : null}
          {!state.canInstall && !state.command ? (
            <p className="muted">
              Install it with <code>install.sh</code>, then retry.
            </p>
          ) : null}
          <button type="button" className="secondary" onClick={() => act('retry')}>
            Retry
          </button>
        </>
      )
    case 'installing':
      return <p className="muted">Installing the Cotta daemon on {name}…</p>
    case 'not_running':
      return (
        <>
          <p>The Cotta daemon is installed on {name} but not running. Start it as a login service; it keeps running when this app is closed.</p>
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
          <p>Register {name} to your Cotta account. Your browser opens to confirm it.</p>
          <p className="muted mono">Machine fingerprint {state.fingerprint}</p>
          <button type="button" onClick={() => act('register')}>
            Register
          </button>
        </>
      )
    case 'registering':
      return (
        <>
          <p>
            Confirm {name} in your browser{state.userCode ? ` with code ${state.userCode}` : ''}.
          </p>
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
    case 'reconnecting':
      return (
        <>
          <p>{state.message}</p>
          <p className="muted">Reconnecting…</p>
          <button type="button" onClick={() => act('retry')}>
            Retry now
          </button>
        </>
      )
    case 'error':
      return (
        <>
          <p className="error">{state.message}</p>
          {state.details ? <pre className="details">{state.details}</pre> : null}
          <button type="button" onClick={() => act('retry')}>
            Retry
          </button>
        </>
      )
  }
}

function CopyableCommand({ command }: { command: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <div className="command">
      <code>{command}</code>
      <button
        type="button"
        className="secondary"
        onClick={() =>
          void navigator.clipboard.writeText(command).then(() => {
            setCopied(true)
            setTimeout(() => setCopied(false), 1500)
          })
        }
      >
        {copied ? 'Copied' : 'Copy'}
      </button>
    </div>
  )
}

/** Adding a machine reached over SSH with the user's own OpenSSH setup. */
export function AddSshMachine({ add }: { add: (destination: string) => Promise<{ id: string } | { error: string }> }) {
  const [destination, setDestination] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setBusy(true)
    const result = await add(destination)
    setBusy(false)
    setError('error' in result ? result.error : null)
  }
  return (
    <main className="desktop-setup">
      <form className="desktop-setup-card" onSubmit={(event) => void submit(event)}>
        <h1>Add a machine over SSH</h1>
        <p>
          Cotta connects with your own <code>ssh</code>: your <code>~/.ssh/config</code>, keys and ssh-agent. Key login must already work; passwords are not used.
        </p>
        <label className="field">
          <span>SSH host</span>
          <input
            value={destination}
            onChange={(event) => setDestination(event.target.value)}
            placeholder="devbox, user@host, or ssh://user@host:2222"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
          />
        </label>
        {error ? <p className="error">{error}</p> : null}
        <button type="submit" disabled={busy || !destination.trim()}>
          Add
        </button>
      </form>
    </main>
  )
}
