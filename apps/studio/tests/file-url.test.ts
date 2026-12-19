import { describe, expect, it } from 'vitest'
import { projectRelFromFileUrl } from '../src/renderer/src/lib/fileUrl'

describe('projectRelFromFileUrl', () => {
  it('preserves UNC hostnames for Windows network-share projects', () => {
    expect(
      projectRelFromFileUrl('file://server/share/contest/paper.pdf', '\\\\server\\share\\contest', 'win32')
    ).toEqual({
      abs: '\\\\server\\share\\contest\\paper.pdf',
      rel: 'paper.pdf'
    })
  })

  it('resolves local Windows drive file URLs inside the project', () => {
    expect(projectRelFromFileUrl('file:///C:/proj/a.md', 'C:\\proj', 'win32')).toEqual({
      abs: 'C:/proj/a.md',
      rel: 'a.md'
    })
  })

  it('returns rel null for paths outside the project', () => {
    expect(projectRelFromFileUrl('file://server/other/paper.pdf', '\\\\server\\share\\contest', 'win32')).toEqual({
      abs: '\\\\server\\other\\paper.pdf',
      rel: null
    })
  })
})
