import { stdin, stdout } from 'node:process'
import { createInterface } from 'node:readline/promises'
import { isSingleUser } from '@cotta/shared'
import { loadGithubConfig, saveGithubConfig } from './auth.js'
import type { ModelCatalogProvider } from './model-catalog.js'
import type { SettingsStore } from './settings-store.js'
import { readSettings } from './turn-options.js'

type Prompt = (question: string) => Promise<string>

/**
 * Seeds the model catalog on first startup so the composer and Settings show real model
 * display names immediately instead of the raw `default` sentinel.
 *
 * When `required` (the stock no-provider official-Anthropic path), a failure here is fatal: the web
 * client's lazy refresh would fail the same way, so we surface it at boot. When a provider allowlist is
 * configured the selected backend isn't authenticated until the user logs in via the web UI, so a boot
 * failure is expected — warn and defer to the post-login lazy refresh (POST /api/settings/model-catalog/refresh).
 */
export async function ensureModelCatalog(store: SettingsStore, provider: ModelCatalogProvider, opts: { required?: boolean } = {}): Promise<void> {
  const required = opts.required ?? true
  if (readSettings(store).modelCatalog) return
  try {
    store.setMany('global', { modelCatalog: await provider() })
  } catch (error) {
    if (!required) {
      console.warn('Model catalog unavailable at startup; deferring to post-login refresh.')
      return
    }
    console.error(
      'Failed to load the model catalog from Claude Code CLI on startup. ' +
        'Check CLI authentication, protocol support, and the claude executable on the service PATH. ' +
        'Fix CLI access and restart Cotta.',
    )
    throw error
  }
}

/**
 * Browser sign-in with GitHub, for the Web UI this server serves. It is opt-in: apps reach a machine as trusted
 * clients with their own keys, so a server with no allowed GitHub user simply refuses browser logins and starts
 * without asking anything. `force` (`cotta start --web-sign-in`) sets it up or changes the user, pre-filling the
 * current one so a blank answer keeps it; it is also the recovery path if an operator locks themselves out.
 * Only a stored config that is no longer valid (more than one user) still asks without being told to.
 */
export async function ensureGithubConfig(store: SettingsStore, opts: { force?: boolean; prompt?: Prompt; isTTY?: boolean } = {}): Promise<void> {
  const existing = loadGithubConfig(store)
  const validUser = isSingleUser(existing.allowedUsers) ? existing.allowedUsers : null
  if (!opts.force && (validUser || !existing.allowedUsers)) return
  const isTTY = opts.isTTY ?? stdin.isTTY
  if (!opts.prompt && !isTTY) {
    console.error(
      opts.force
        ? 'Setting up Web sign-in needs an interactive terminal. Run `cotta start --web-sign-in` in one.'
        : `Stored GitHub allowed user "${existing.allowedUsers}" is invalid: Cotta now allows exactly one GitHub user. Run \`cotta start --web-sign-in\` in an interactive terminal to fix it.`,
    )
    process.exit(1)
  }
  const rl = opts.prompt ? null : createInterface({ input: stdin, output: stdout })
  const prompt: Prompt = opts.prompt ?? ((question) => rl!.question(question))
  try {
    console.log('Web sign-in lets one GitHub user open this server in a browser. Apps such as Desktop do not need it.\n')
    const allowedUser = (await prompt(`GitHub username allowed to sign in (not email)${validUser ? ` [${validUser}]` : ''}: `)).trim() || validUser || ''
    if (!allowedUser) {
      console.error('A GitHub username is required.')
      process.exit(1)
    }
    if (!isSingleUser(allowedUser)) {
      console.error('Exactly one GitHub user is allowed.')
      process.exit(1)
    }
    // saveGithubConfig revokes every stored auth session atomically when the allowed user changes, so an operator
    // who only inspects the value keeps their session; the recovery path still locks out the previous user
    // whenever the allowed login actually changes.
    saveGithubConfig(store, { allowedUsers: allowedUser })
  } finally {
    rl?.close()
  }
}
