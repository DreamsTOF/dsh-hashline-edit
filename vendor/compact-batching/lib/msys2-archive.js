// Shared by npm postinstall and the first Windows Bash call. No host modules
// or writable package directory are required to provision the archive.
import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import { Agent, get } from 'node:https'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { payloadBase, sha256File, verifyKeyFiles } from './msys2-payload.js'

const assets = fileURLToPath(new URL('../vendor/msys2/', import.meta.url))
const release = 'https://github.com/DreamsTOF/dsh-msys2-runtime/releases/download/'
const hosts = new Set(['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com'])
const inFlight = new Map()

export function dshHome(env = process.env) {
  const profile = env.USERPROFILE || (env.HOMEDRIVE && env.HOMEPATH && env.HOMEDRIVE + env.HOMEPATH)
  return env.DSH_HOME ?? join(profile || homedir(), '.dsh')
}

async function request(url, agent, signal) {
  for (let redirects = 0; redirects <= 5; redirects++) {
    if (url.protocol !== 'https:' || !hosts.has(url.hostname) || url.port || url.username || url.password)
      throw new Error('untrusted MSYS2 release redirect')
    const res = await new Promise((resolve, reject) => {
      get(url, { agent, signal, headers: { 'User-Agent': 'dsh-hashline-edit' } }, resolve).on('error', reject)
    })
    if (res.statusCode === 200) return res
    res.destroy()
    if (![301, 302, 303, 307, 308].includes(res.statusCode) || !res.headers.location)
      throw new Error('MSYS2 release returned HTTP ' + res.statusCode)
    url = new URL(res.headers.location, url)
  }
  throw new Error('too many MSYS2 release redirects')
}

async function valid(file, archive) {
  const stat = await lstat(file).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  return stat?.isFile() && stat.size === archive.bytes && await sha256File(file) === archive.sha256
}

async function provision(target, archive, local, proxyEnv, fetchStream) {
  if (await valid(local, archive)) return local
  if (await valid(target, archive)) return target
  const url = new URL('msys2-' + archive.sha256.slice(0, 16) + '/msys2-usr.tar.gz', release)
  const temp = target + '.' + randomUUID() + '.part'
  const proxy = proxyEnv?.HTTPS_PROXY || proxyEnv?.https_proxy || process.env.https_proxy ||
    process.env.HTTPS_PROXY || process.env.npm_config_https_proxy || process.env.npm_config_proxy ||
    process.env.http_proxy || process.env.HTTP_PROXY
  const agent = new Agent({ proxyEnv: {
    HTTPS_PROXY: proxy,
    NO_PROXY: proxyEnv?.NO_PROXY ?? process.env.no_proxy ?? process.env.NO_PROXY,
  } })
  const signal = AbortSignal.timeout(180000)
  let file
  try {
    file = await open(temp, 'wx', 0o600)
    let bytes = 0
    const hash = createHash('sha256')
    async function* checkedChunks() {
      const chunks = await fetchStream(url, agent, signal)
      for await (const chunk of chunks) {
        bytes += chunk.length
        if (bytes > archive.bytes) throw new Error('oversized MSYS2 archive')
        hash.update(chunk)
        yield chunk
      }
    }
    // Finish opening and closing before cleanup, even for a rejected first chunk.
    try { await file.writeFile(checkedChunks(), { signal }) }
    finally { await file.close() }
    if (bytes !== archive.bytes || hash.digest('hex') !== archive.sha256)
      throw new Error('MSYS2 archive size or SHA-256 mismatch')
    try { await rename(temp, target) }
    catch (error) {
      if (!await valid(target, archive)) throw error
    }
    return target
  } finally {
    agent.destroy()
    if (file) await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error })
  }
}

export async function ensureArchive({ home, manifest, proxyEnv, local = join(assets, 'msys2-usr.tar.gz'), fetchStream = request }) {
  const archive = manifest?.archive
  if (!/^[a-f0-9]{64}$/.test(archive?.sha256) || !Number.isSafeInteger(archive.bytes) || archive.bytes <= 0)
    throw new Error('invalid MSYS2 archive manifest')
  const base = payloadBase(home)
  const target = join(base, archive.sha256 + '.tar.gz')
  await mkdir(base, { recursive: true })
  if (!inFlight.has(target)) {
    const pending = provision(target, archive, local, proxyEnv, fetchStream)
    inFlight.set(target, pending.finally(() => inFlight.delete(target)))
  }
  return inFlight.get(target)
}

export async function prefetch({ platform = process.platform, arch = process.arch, env = process.env } = {}) {
  if (platform !== 'win32' || arch !== 'x64' || env.DSH_MSYS2_ROOT) return
  const home = dshHome(env)
  const manifest = JSON.parse(await readFile(join(assets, 'manifest.json'), 'utf8'))
  const prefix = join(payloadBase(home), manifest.archive.sha256)
  try {
    await lstat(prefix)
    await verifyKeyFiles(prefix, manifest)
    return
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  await ensureArchive({ home, manifest })
}

if (import.meta.main) {
  prefetch().catch(error => {
    // An offline install must still leave non-Bash tools usable.
    console.warn('dsh-hashline-edit: MSYS2 prefetch failed (' + (error.code ?? error.message) +
      '). Bash will retry on first use. Check HTTPS_PROXY or provide DSH_MSYS2_ROOT.')
  })
}
