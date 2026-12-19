/** Convert a file:// URL pointing inside the active project into a project-relative path for preview. */
export function projectRelFromFileUrl(
  href: string,
  projectPath: string | undefined,
  platform: string
): { abs: string; rel: string | null } | null {
  try {
    const parsed = new URL(href)
    if (parsed.protocol !== 'file:') return null
    const host = parsed.hostname && parsed.hostname.toLowerCase() !== 'localhost' ? parsed.hostname : ''
    let abs = decodeURIComponent(parsed.pathname)
    if (host) abs = platform === 'win32' ? `\\\\${host}${abs.replace(/\//g, '\\')}` : `//${host}${abs}`
    // file:///C:/foo -> C:/foo on Windows
    else if (/^\/[A-Za-z]:\//.test(abs)) abs = abs.slice(1)
    const normAbs = abs.replace(/\\/g, '/')
    if (!projectPath) return { abs, rel: null }
    const normRoot = projectPath.replace(/\\/g, '/').replace(/\/+$/, '')
    const win = /^[A-Za-z]:\//.test(normRoot) || normRoot.startsWith('//') || platform === 'win32'
    const lhs = win ? normAbs.toLowerCase() : normAbs
    const rhs = win ? normRoot.toLowerCase() : normRoot
    if (lhs.startsWith(rhs + '/')) {
      return { abs, rel: normAbs.slice(normRoot.length + 1) }
    }
    return { abs, rel: null }
  } catch {
    return null
  }
}
