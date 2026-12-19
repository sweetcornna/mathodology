import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { expect, it } from 'vitest'
import { acpMcpServers } from '../src/main/agents/acp'

it('uses session-relative PATH entries and platform-specific environment casing', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'studio-path-'))
  try {
    const exe = process.platform === 'win32' ? 'server.exe' : 'server'
    for (const dir of ['local', 'global']) {
      mkdirSync(join(cwd, dir))
      writeFileSync(join(cwd, dir, exe), '', { mode: 0o755 })
    }
    const global = join(cwd, 'global')
    const lookup = (env: Record<string, string>) => acpMcpServers([
      { id: 'custom', name: 'Custom', enabled: true, command: 'server', env }
    ], false, { PATH: global }, cwd)[0].command
    expect(lookup({ PATH: 'local' + delimiter + global })).toBe(join(cwd, 'local', exe))
    expect(lookup({ Path: 'local' })).toBe(join(cwd, process.platform === 'win32' ? 'local' : 'global', exe))
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})
