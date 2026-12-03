// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { SettingsPanel } from './settings-panel'

beforeAll(() => {
  // jsdom does not implement the native <dialog> modal methods the editor uses.
  HTMLDialogElement.prototype.showModal = function showModal() {
    this.open = true
  }
  HTMLDialogElement.prototype.close = function close() {
    this.open = false
  }
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const baseSettings = {
  timeZone: 'UTC',
  defaultPermissionMode: 'default' as const,
  defaultModel: 'default' as const,
  defaultEffort: 'medium' as const,
  useOneMillionContext: true,
  autoCompactPercent: undefined,
  showDebugNav: false,
}

describe('SettingsPanel', () => {
  function stubBuildInfo(cliStatuses: unknown[]) {
    const statuses = [...cliStatuses]
    const fetchMock = vi.fn((url: string) => {
      if (url === '/api/build-info') return Promise.resolve(new Response(JSON.stringify({ version: '0.1.1', commit: null, claudeCodeCliVersion: null, uptimeSeconds: 60 }), { status: 200 }))
      if (url.startsWith('/api/machine/claude-cli')) return Promise.resolve(new Response(JSON.stringify(statuses.length > 1 ? statuses.shift() : statuses[0]), { status: 200 }))
      return Promise.resolve(new Response('{}', { status: 404 }))
    })
    vi.stubGlobal('fetch', fetchMock)
    render(
      <QueryClientProvider client={new QueryClient()}>
        <SettingsPanel settings={baseSettings} />
      </QueryClientProvider>,
    )
    return fetchMock
  }

  it.each<[unknown, string]>([
    [{ state: 'ready', path: '/bin/claude', version: '2.1.322', minimumVersion: '2.0.0', verified: true }, 'Claude Code CLI version 2.1.322'],
    [{ state: 'ready', path: '/bin/claude', version: '9.0.0', minimumVersion: '2.0.0', verified: false }, 'Claude Code CLI version 9.0.0 (newer than this Cotta release was tested with)'],
  ])('shows the machine CLI in build info (%#)', async (status, label) => {
    stubBuildInfo([status])
    const version = await screen.findByText(label)
    expect(version.closest('footer')?.className).toBe('settings-build-info')
    expect(screen.queryByText(/Claude Agent SDK/)).toBeNull()
  })

  it('says how to fix a missing or outdated CLI, and rechecks without a restart', async () => {
    const fetchMock = stubBuildInfo([
      { state: 'unsupported', path: '/bin/claude', version: '1.0.0', minimumVersion: '2.0.0', installDocsUrl: 'https://docs.example/setup' },
      { state: 'ready', path: '/bin/claude', version: '2.1.0', minimumVersion: '2.0.0', verified: true },
    ])
    const problem = await screen.findByRole('alert')
    expect(problem.textContent).toContain('older than 2.0.0')
    expect(screen.getByRole('link', { name: 'Install guide' }).getAttribute('href')).toBe('https://docs.example/setup')

    fireEvent.click(screen.getByRole('button', { name: 'Recheck' }))
    expect(await screen.findByText('Claude Code CLI version 2.1.0')).toBeTruthy()
    expect(fetchMock).toHaveBeenCalledWith('/api/machine/claude-cli/recheck', expect.objectContaining({ method: 'POST' }))
  })

  it('lists IANA time zones and saves the selected value', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(new Response(JSON.stringify({ settings: { timeZone: 'America/New_York' } }), { status: 200 })))
    vi.stubGlobal('fetch', fetchMock)
    render(
      <QueryClientProvider client={new QueryClient()}>
        <SettingsPanel settings={baseSettings} />
      </QueryClientProvider>,
    )

    const select = screen.getByRole('combobox', { name: 'Time zone' })
    expect((select as HTMLSelectElement).value).toBe('UTC')
    expect(screen.getByRole('option', { name: 'UTC' })).toBeTruthy()
    expect(screen.getByRole('option', { name: /America\/New_York/ })).toBeTruthy()
    await userEvent.selectOptions(select, 'America/New_York')

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/settings', expect.objectContaining({ method: 'PUT', body: JSON.stringify({ settings: { timeZone: 'America/New_York' } }) })))
  })
})
