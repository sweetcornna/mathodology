import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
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

it('passes Studio connectors as ACP MCP servers with absolute commands', () => {
  const dir = mkdtempSync(join(tmpdir(), 'acp-mcp-'))
  const uvx = join(dir, process.platform === 'win32' ? 'uvx.exe' : 'uvx')
  writeFileSync(uvx, '')
  chmodSync(uvx, 0o755)
  const connectors = [
    { id: 'search', name: 'Search', enabled: true, command: 'uvx', args: ['free-search-mcp'], env: { A: '1' } },
    { id: 'remote', name: 'Remote', enabled: true, url: 'https://mcp.example/mcp' }
  ]
  expect(acpMcpServers(connectors, false, { PATH: dir }, '/tmp/project')).toEqual([
    { name: 'search', command: uvx, args: ['free-search-mcp'], env: [{ name: 'A', value: '1' }] }
  ])
  expect(acpMcpServers(connectors, true, { PATH: dir }, '/tmp/project')[1]).toEqual({
    type: 'http', name: 'remote', url: 'https://mcp.example/mcp', headers: []
  })
  expect(acpMcpServers([{ id: 'local', name: 'Local', enabled: true, command: './bin/serve' }], false, { PATH: dir }, '/tmp/project')[0].command)
    .toBe(resolve('/tmp/project', './bin/serve'))
  expect(acpMcpServers([{ id: 'abs', name: 'Abs', enabled: true, command: uvx }], false, { PATH: dir }, '/tmp/project')[0].command).toBe(uvx)

  const dirA = mkdtempSync(join(tmpdir(), 'acp-mcp-a-'))
  const dirB = mkdtempSync(join(tmpdir(), 'acp-mcp-b-'))
  const binName = process.platform === 'win32' ? 'tool.exe' : 'tool'
  const binA = join(dirA, binName)
  const binB = join(dirB, binName)
  writeFileSync(binA, '')
  writeFileSync(binB, '')
  chmodSync(binA, 0o755)
  chmodSync(binB, 0o755)
  expect(
    acpMcpServers([{ id: 'custom', name: 'Custom', enabled: true, command: 'tool', env: { PATH: dirB } }], false, { Path: dirA }, '/tmp/project')[0].command
  ).toBe(binB)
})
