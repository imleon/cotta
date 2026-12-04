import { type FormEvent, useEffect, useState } from 'react'
import type { CloudAccountState, CottaDesktopBridge, MachineAction, MachineState, MachineSummary } from '../shared/machines'

type Props = {
  machine: MachineSummary
  act: (action: MachineAction) => void
  remove: () => void
  openExternal: (url: string) => void
  /** For an SSH machine that cannot be reached: switch to a direct connection to the same host. */
  connectWithoutSsh?: () => void
  /** Shown over the workbench: back to it. */
  done?: () => void
  /** An account machine with a direct address: pair this app with it there. */
  pair?: () => void
  /** Add the machine another way (over SSH, or at an address the user enters). */
  addMachine?: () => void
}

/** One screen per setup step of a machine's Cotta daemon, with the step's action. */
export function MachineSetup({ machine, act, remove, openExternal, connectWithoutSsh, done, pair, addMachine }: Props) {
  const name = machine.kind === 'local' ? 'this Mac' : machine.label
  return (
    <main className="desktop-setup">
      <section className="desktop-setup-card" aria-live="polite">
        <h1>Cotta on {machine.kind === 'local' ? 'this Mac' : <span className="mono-title">{machine.label}</span>}</h1>
        {machine.state.phase === 'unpaired' ? (
          <Unpaired state={machine.state} name={name} pair={pair} addMachine={addMachine} />
        ) : (
          <Step state={machine.state} name={name} remote={machine.kind === 'ssh'} act={act} openExternal={openExternal} />
        )}
        {machine.kind === 'direct' && machine.address && machine.state.phase !== 'awaiting_connect' ? (
          <>
            <p className="muted">
              Reached directly at <span className="mono">{machine.address}</span>.
            </p>
            <CloudAccountPanel purpose="follow" />
          </>
        ) : null}
        {machine.kind === 'ssh' && machine.state.phase === 'error' && connectWithoutSsh ? (
          <>
            <p className="muted">
              If this Mac cannot reach {name} over SSH, connect directly instead: you run one command on {name}, no SSH needed.
            </p>
            <button type="button" className="secondary" onClick={connectWithoutSsh}>
              Connect without SSH
            </button>
          </>
        ) : null}
        {done && machine.state.phase === 'ready' ? (
          <button type="button" onClick={done}>
            Back to workbench
          </button>
        ) : null}
        {machine.kind === 'ssh' || machine.kind === 'direct' ? (
          <button type="button" className="link" onClick={remove}>
            Remove this machine from Cotta
          </button>
        ) : null}
      </section>
    </main>
  )
}

/** A machine on the user's account that this app has not paired with yet. */
function Unpaired({ state, name, pair, addMachine }: { state: Extract<MachineState, { phase: 'unpaired' }>; name: string; pair?: () => void; addMachine?: () => void }) {
  return (
    <>
      <p>
        {name} is on your Cotta account{state.online ? '' : ' (not seen recently)'}, but this app is not paired with it yet. Pairing needs one command on {name}, so that only you can let an app in.
      </p>
      {state.address ? (
        <>
          <p className="muted">
            It accepts direct connections at <span className="mono">{state.address}</span>.
          </p>
          <div className="actions">
            <button type="button" onClick={pair}>
              Pair with {name}
            </button>
            <button type="button" className="secondary" onClick={addMachine}>
              Add another way
            </button>
          </div>
        </>
      ) : (
        <>
          <p className="muted">
            It does not accept direct connections. Add it over SSH, or run <code>cotta connect</code> on it and connect without SSH.
          </p>
          <button type="button" onClick={addMachine}>
            Add {name}
          </button>
        </>
      )}
    </>
  )
}

function Step({ state, name, remote, act, openExternal }: { state: MachineState; name: string; remote: boolean; act: Props['act']; openExternal: Props['openExternal'] }) {
  switch (state.phase) {
    case 'checking':
      return <p className="muted">{remote ? `Connecting to ${name} over SSH…` : `Connecting to ${name}…`}</p>
    case 'awaiting_connect':
      return (
        <>
          <p>
            Run this on {name}. It installs Cotta there (or updates it), and lets this Mac connect at <span className="mono">{state.address}</span>; this page continues by itself once it does.
          </p>
          <CopyableCommand command={state.installCommand} />
          <p className="muted">If Cotta is already installed there, this is enough:</p>
          <CopyableCommand command={state.connectCommand} />
          <p className="muted">
            The command carries a one-time code for this Mac; it works until {new Date(state.codeExpiresAtMs).toLocaleTimeString()}.{' '}
            <button type="button" className="link inline" onClick={() => act('new_code')}>
              New code
            </button>
          </p>
        </>
      )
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
    case 'updating':
      return (
        <p className="muted">
          Updating the Cotta daemon on {name} from {state.from} to {state.to}, the version this app goes with. Running sessions carry on.
        </p>
      )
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

/**
 * Adding a machine: over SSH with the user's own OpenSSH setup, or directly (for a machine this Mac cannot reach over
 * SSH), where the user runs a command on the machine.
 */
export function AddMachine({
  addSsh,
  addDirect,
}: {
  addSsh: (destination: string) => Promise<{ id: string } | { error: string }>
  addDirect: (address: string) => Promise<{ id: string } | { error: string }>
}) {
  const [destination, setDestination] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const submit = async (add: (value: string) => Promise<{ id: string } | { error: string }>) => {
    setBusy(true)
    const result = await add(destination)
    setBusy(false)
    setError('error' in result ? result.error : null)
  }
  return (
    <main className="desktop-setup">
      <form
        className="desktop-setup-card"
        onSubmit={(event: FormEvent) => {
          event.preventDefault()
          void submit(addSsh)
        }}
      >
        <h1>Add a machine</h1>
        <p>
          Over SSH, Cotta uses your own <code>ssh</code>: your <code>~/.ssh/config</code>, keys and ssh-agent (key login must already work). If this Mac cannot SSH to it, connect without SSH: you run
          one command on the machine and this Mac connects to the address you enter.
        </p>
        <label className="field">
          <span>SSH host, or address</span>
          <input
            value={destination}
            onChange={(event) => setDestination(event.target.value)}
            placeholder="devbox, user@host, 100.84.24.84, or devbox.lan:3443"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
          />
        </label>
        {error ? <p className="error">{error}</p> : null}
        <div className="actions">
          <button type="submit" disabled={busy || !destination.trim()}>
            Connect over SSH
          </button>
          <button type="button" className="secondary" disabled={busy || !destination.trim()} onClick={() => void submit(addDirect)}>
            Connect without SSH
          </button>
        </div>
        <CloudAccountPanel purpose="add" />
      </form>
    </main>
  )
}

declare global {
  interface Window {
    cottaDesktop: CottaDesktopBridge
  }
}

const desktop = window.cottaDesktop

/** The Cotta account sign-in, which lets machines added without SSH follow their address when it changes. */
export function CloudAccountPanel({ purpose }: { purpose: 'follow' | 'add' }) {
  const [account, setAccount] = useState<CloudAccountState | null>(null)
  useEffect(() => {
    const unsubscribe = desktop.onCloudAccount(setAccount)
    void desktop.cloudAccount().then(setAccount)
    return unsubscribe
  }, [])
  if (!account) return null
  if (account.status === 'signed_in')
    return (
      <p className="muted">
        Signed in to Cotta as <strong>{account.githubLogin}</strong>
        {purpose === 'follow' ? ': when the address changes, this Mac follows it.' : '.'}{' '}
        <button type="button" className="link inline" onClick={() => void desktop.cloudSignOut()}>
          Sign out
        </button>
      </p>
    )
  if (account.status === 'signing_in')
    return (
      <p className="muted">
        Finish signing in in your browser…{' '}
        <button type="button" className="link inline" onClick={() => void desktop.cancelCloudSignIn()}>
          Cancel
        </button>
      </p>
    )
  return (
    <>
      <p className="muted">
        {purpose === 'follow'
          ? 'If its address changes, this Mac can follow it when signed in to your Cotta account (where the machine reports its address).'
          : 'Machines added without SSH follow their address when it changes once this Mac is signed in to your Cotta account.'}{' '}
        <button type="button" className="link inline" onClick={() => void desktop.cloudSignIn()}>
          Sign in
        </button>
      </p>
      {account.error ? <p className="error">{account.error}</p> : null}
    </>
  )
}

/** The host an SSH destination names (`user@host`, `ssh://user@host:port`, or a config alias as is). */
export function sshHost(destination: string): string {
  const url = destination.startsWith('ssh://') ? destination.slice('ssh://'.length) : destination
  const host = url.split('@').at(-1) ?? url
  return host.replace(/:\d+$/, '')
}
