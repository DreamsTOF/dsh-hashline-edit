/**
 * The vendored MSYS2 `usr` tree: how the first use unpacks it, where it lands,
 * and the environment a child gets when it runs that tree's `bash.exe` instead
 * of whatever bash the host happens to expose.
 *
 * The payload is one pinned GitHub Release archive plus
 * `vendor/msys2/manifest.json`, which carries the archive's digest and one
 * digest per member. The prepared tree is content-addressed by the *archive*
 * digest — `<dshHome>/dsh-compact-batching/msys2/<archive sha256>/` — so a new
 * payload lands beside the old one instead of overwriting a tree a running
 * session still holds, and "is this tree the one the manifest describes" needs
 * no separate version bookkeeping.
 *
 * Extraction is staged in a sibling directory and renamed into place: a crash,
 * a full disk or a kill leaves no half-unpacked tree at the final path. An
 * existing tree is accepted after its two integrity anchors — `usr/bin/bash.exe`
 * and `usr/bin/msys-2.0.dll` — hash to the manifest values; the other ~13k
 * members are deliberately not re-hashed on every start (that costs a full
 * 220 MB read per launch and buys nothing a crash cannot break in the same
 * window). `test/msys-payload.test.mjs` checks the archive against the whole
 * manifest instead, and unpacks the real payload once when
 * `MSYS2_PAYLOAD_FULL_TEST=1` is set.
 *
 * Failures are thrown, never degraded: an unverifiable archive, a corrupt tree
 * or an ambiguous payload directory is an error the caller must see, because
 * silently running the host's bash would hide exactly the mismatch this payload
 * exists to remove.
 *
 * Terminal noise is pinned off, but locale is left alone: LANG/LC_* are not
 * touched, so the child runs under whatever default the host and MSYS2 supply.
 * The MSYS2 additions are the tree's own `bin` first on `PATH`, `MSYSTEM=MSYS`
 * (this is the msys runtime tree, not a `mingw64` one) and `TMPDIR` under the
 * unpack prefix, which is where the cygwin runtime would mount `/tmp`.
 *
 * @module dsh-compact-batching/msys2-payload
 */
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync, readdirSync, statSync } from 'node:fs'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { basename, delimiter, dirname, join } from 'node:path'

/** The two members whose digest decides whether a prepared tree is usable. */
const KEY_FILES = Object.freeze(['usr/bin/bash.exe', 'usr/bin/msys-2.0.dll'])

/** Payload directory below a DSH home, before the content-addressed level. */
const PAYLOAD_DIR = join('dsh-compact-batching', 'msys2')

/** A staging tree older than this was abandoned by a killed process. */
const PAYLOAD_STAGING_TTL_MS = 60 * 60 * 1000
/** A superseded payload version is kept this long in case a live session still holds it. */
const PAYLOAD_VERSION_GRACE_MS = 24 * 60 * 60 * 1000
/** Content-addressed prepared-tree names; anything else is never a version to reclaim. */
const PREPARED_NAME = /^[0-9a-f]{64}$/
/**
 * Give the prepared tree a `/<letter>` mount for every present drive, the shape an
 * MSYS2 fstab would. Without it the runtime auto-mounts drives only under `/cygdrive`,
 * so a `command` writing `/d/x` fails while `workdir`'s `D:/x` works. Derived from
 * the drives present at prepare time, so re-running it is idempotent.
 * @param {string} prefix - the unpack prefix the runtime mounts at `/`.
 */
export async function ensureDriveMounts(prefix) {
    const lines = []
    for (let code = 65; code <= 90; code += 1) {
        const letter = String.fromCharCode(code)
        if (!existsSync(letter + ':/')) continue
        lines.push(`${letter}:/ /${letter.toLowerCase()} ntfs binary,noacl,auto 1 1`)
    }
    const etc = join(prefix, 'etc')
    await mkdir(etc, { recursive: true })
    await writeFile(join(etc, 'fstab'), lines.join('\n') + '\n')
    await writeFile(join(etc, 'bash.mount-env'), 'mount -a 2>/dev/null || true\n')
}

/**
/**
 * Terminal-noise pins. Locale variables are deliberately absent: the child
 * keeps its default locale instead of being forced onto UTF-8.
 */
const ENV_OVERRIDES = Object.freeze({
    // Never let the runtime rewrite a Windows path in argv into `/c/...`: the caller
    // wrote `C:\...` and the sandbox may map `/c/...` to a different tree, so the
    // rewritten argument names the wrong file (or none). MSYS_NO_PATHCONV is the
    // Git-Bash spelling; MSYS2_ARG_CONV_EXCL is the msys2-runtime spelling this tree
    // ships, so both are pinned.
    MSYS_NO_PATHCONV: '1',
    MSYS2_ARG_CONV_EXCL: '*',
    NO_COLOR: '1',
    TERM: 'dumb',
    PAGER: 'cat',
    GIT_PAGER: 'cat',
})

/** SHA-256 of a file, streamed so an ~85 MB archive never lands in memory. */
export async function sha256File(file) {
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(file))
        hash.update(chunk)
    return hash.digest('hex')
}

/**
 * Assert that `prefix` (the unpack prefix holding `usr/`) is the tree the
 * manifest describes, by hashing the two integrity anchors only.
 * @param {string} prefix - the directory that contains `usr`.
 * @param {{ files?: Record<string, { sha256?: string, bytes?: number }> }} manifest
 * @returns {Promise<void>}
 */
export async function verifyKeyFiles(prefix, manifest) {
    const files = manifest?.files
    if (files === null || typeof files !== 'object')
        throw new Error('msys2 payload: manifest.files is missing, so no prepared tree can be verified')
    for (const relative of KEY_FILES) {
        const entry = files[relative]
        if (entry === null || typeof entry !== 'object' || typeof entry.sha256 !== 'string')
            throw new Error(`msys2 payload: the manifest carries no digest for ${relative}`)
        const absolute = join(prefix, relative)
        if (!existsSync(absolute))
            throw new Error(`msys2 payload: ${relative} is missing from ${prefix}, which is not a complete MSYS2 tree`)
        const actual = await sha256File(absolute)
        if (actual !== entry.sha256)
            throw new Error(`msys2 payload: ${relative} in ${prefix} hashes to ${actual} but the manifest names ${entry.sha256}; delete ${prefix} to unpack a fresh tree`)
    }
}

/** Assert the two integrity anchors exist below an unpack prefix, without hashing them. */
function assertKeyFilesExist(prefix) {
    for (const relative of KEY_FILES) {
        const absolute = join(prefix, relative)
        if (!existsSync(absolute))
            throw new Error(`msys2 payload: ${absolute} is missing; ${prefix} is not a complete MSYS2 tree`)
    }
}

/**
 * Unpack `archivePath` into `destination` with the system tar.
 *
 * The archive is named to tar as a bare file with `cwd` set to its directory:
 * GNU tar reads an absolute `D:\...` argument as a remote host specification
 * (`--force-local` would be the alternative) while bsdtar does not, and naming
 * it relatively keeps one command line correct for both.
 */
function extractArchive(archivePath, destination) {
    const result = spawnSync('tar', ['-xzf', basename(archivePath), '-C', destination], {
        cwd: dirname(archivePath),
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
    })
    if (result.error)
        throw new Error(`msys2 payload: cannot run tar to unpack ${archivePath}: ${result.error.message}`)
    if (result.status !== 0)
        throw new Error(`msys2 payload: tar exited ${result.status} unpacking ${archivePath}: ${(result.stderr ?? '').trim()}`)
}

/**
 * The prepared `usr` root of the vendored MSYS2 tree.
 *
 * Resolution order: an explicit `DSH_MSYS2_ROOT` (the usr tree to use instead
 * of the prepared one, e.g. a developer's own checkout) and then the single
 * prepared tree below `<dshHome>/dsh-compact-batching/msys2/`. Both are checked
 * for the integrity anchors; nothing is unpacked here, so callers that may run
 * before the first use must call {@link prepareMsys}.
 * @param {{ dshHome?: string, env?: NodeJS.ProcessEnv, expectedSha?: string }} [options] - `expectedSha` names the archive digest whose tree the caller needs; without it a multi-tree directory is an explicit error rather than a guess.
 * @returns {string} absolute path of the `usr` tree.
 */
export function resolveMsysRoot({ dshHome, env = process.env, expectedSha } = {}) {
    const pinned = env.DSH_MSYS2_ROOT
    if (typeof pinned === 'string' && pinned !== '') {
        assertKeyFilesExist(dirname(pinned))
        return pinned
    }
    const base = payloadBase(dshHome)
    if (!existsSync(base))
        throw new Error(`msys2 payload is not unpacked: ${base} does not exist; call prepareMsys() first`)
    const prepared = readdirSync(base, { withFileTypes: true }).filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
    if (prepared.length === 0)
        throw new Error(`msys2 payload is not unpacked: ${base} holds no prepared tree; call prepareMsys() first`)
    const match = typeof expectedSha === 'string' && expectedSha !== ''
        ? prepared.filter(entry => entry.name === expectedSha)
        : prepared
    if (match.length === 0)
        throw new Error(`msys2 payload: no prepared tree matches ${String(expectedSha)}; ${base} holds ${prepared.map(entry => entry.name).join(', ')}`)
    if (match.length > 1)
        throw new Error(`msys2 payload is ambiguous: ${base} holds ${match.length} prepared trees (${match.map(entry => entry.name).join(', ')}); set DSH_MSYS2_ROOT to the usr tree to use or pass expectedSha`)
    const prefix = join(base, match[0].name)
    assertKeyFilesExist(prefix)
    return join(prefix, 'usr')
}

/**
 * Unpack the payload on first use and return its `usr` root.
 *
 * A tree already at the content-addressed path is verified by the two integrity
 * anchors and reused, so repeated calls are cheap; a first call hashes the
 * archive against `manifest.archive.sha256` (the directory name), unpacks into
 * a staging sibling, verifies the anchors and renames the staging tree into
 * place. The `tmp` directory the environment points `TMPDIR` at is created
 * inside the staging tree, so it appears atomically with the tree itself.
 * @param {{ dshHome?: string, archivePath?: string, resolveArchive?: () => Promise<string>, manifest: { archive?: { sha256?: string }, files?: Record<string, { sha256?: string }> }, env?: NodeJS.ProcessEnv }} options
 * @returns {Promise<{ root: string, prefix: string, extracted: boolean }>}
 */
export async function prepareMsys({ dshHome, archivePath, resolveArchive, manifest, env = process.env }) {
    const archive = manifest?.archive
    if (archive === null || typeof archive !== 'object' || !PREPARED_NAME.test(archive.sha256))
        throw new Error('msys2 payload: manifest.archive.sha256 is missing, so no payload can be unpacked')
    const pinned = env.DSH_MSYS2_ROOT
    if (typeof pinned === 'string' && pinned !== '') {
        await verifyKeyFiles(dirname(pinned), manifest)
        // A pinned root is operator-owned; failing to add mounts keeps /cygdrive only.
        try { await ensureDriveMounts(dirname(pinned)) } catch { /* read-only pinned root */ }
        return { root: pinned, prefix: dirname(pinned), extracted: false, tmpDir: tmpdir() }
    }
    const base = payloadBase(dshHome)
    // A killed unpack leaves a staging tree behind, and an upgraded payload leaves the
    // previous version tree behind: both are hundreds of megabytes nothing else reclaims.
    await reclaimPayloadSiblings(base, archive.sha256)
    const prefix = join(base, archive.sha256)
    const root = join(prefix, 'usr')
    if (existsSync(prefix)) {
        await verifyKeyFiles(prefix, manifest)
        await ensureDriveMounts(prefix)
        await mkdir(join(prefix, 'tmp'), { recursive: true })
        return { root, prefix, extracted: false, tmpDir: join(prefix, 'tmp') }
    }
    if (!archivePath && resolveArchive) archivePath = await resolveArchive()
    if (typeof archivePath !== 'string' || !existsSync(archivePath))
        throw new Error(`msys2 payload: the archive is missing at ${String(archivePath)}`)
    const digest = await sha256File(archivePath)
    if (digest !== archive.sha256)
        throw new Error(`msys2 payload: ${archivePath} hashes to ${digest} but the manifest names ${archive.sha256}`)
    await mkdir(base, { recursive: true })
    const staging = join(base, `.unpacking-${process.pid}-${Date.now()}`)
    await rm(staging, { recursive: true, force: true })
    await mkdir(staging, { recursive: true })
    try {
        extractArchive(archivePath, staging)
        await verifyKeyFiles(staging, manifest)
        await mkdir(join(staging, 'tmp'), { recursive: true })
        try {
            await rename(staging, prefix)
        }
        catch (error) {
            // A concurrent first use may have renamed its own verified tree into
            // place first. Accept that tree; anything else is the real failure.
            if (!existsSync(prefix))
                throw error
            await rm(staging, { recursive: true, force: true })
            await verifyKeyFiles(prefix, manifest)
            await ensureDriveMounts(prefix)
            return { root, prefix, extracted: false, tmpDir: join(prefix, 'tmp') }
        }
    }
    catch (error) {
        await rm(staging, { recursive: true, force: true })
        throw error
    }
    await ensureDriveMounts(prefix)
    return { root, prefix, extracted: true, tmpDir: join(prefix, 'tmp') }
}

/**
 * The environment overrides to merge over `ambient` when spawning the vendored
 * `bash.exe`; they are not a complete environment, because the host's subprocess
 * service is what merges them and scrubs credentials from the rest of `ambient`.
 *
 * `PATH` puts the tree's own `bin` first (and drops any later duplicate of it),
 * `TMPDIR` points at the `tmp` directory {@link prepareMsys} created under the
 * unpack prefix. LANG/LC_* are passed through untouched, so no UTF-8 locale is
 * imposed on commands that work with other encodings.
 * @param {string} root - the `usr` tree returned by {@link prepareMsys}.
 * @param {NodeJS.ProcessEnv} [ambient] - the environment this one is derived from.
 * @returns {NodeJS.ProcessEnv} the overrides to merge over `ambient`.
 */
export function msysEnv(root, ambient = process.env, tmpDir = join(dirname(root), 'tmp')) {
    const env = {
        ...ENV_OVERRIDES,
        MSYSTEM: 'MSYS',
        PATH: prependPath(join(root, 'bin'), ambient.PATH),
        TMPDIR: tmpDir,
    }
    // Non-interactive bash sources BASH_ENV, so every command mount -a's the drive
    // fstab before it runs: `command` then sees the same /<letter> roots as workdir.
    const mountEnv = join(dirname(root), 'etc', 'bash.mount-env')
    if (existsSync(mountEnv)) env.BASH_ENV = mountEnv
    return env
}

/** `bin` first, any later exact duplicate of it dropped. */
function prependPath(bin, ambientPath) {
    const entries = typeof ambientPath === 'string' && ambientPath !== ''
        ? ambientPath.split(delimiter).filter(entry => entry !== '' && entry !== bin)
        : []
    return [bin, ...entries].join(delimiter)
}

/** `<dshHome>/dsh-compact-batching/msys2`, refusing a missing home. */
export function payloadBase(dshHome) {
    if (typeof dshHome !== 'string' || dshHome === '')
        throw new Error('msys2 payload: dshHome is required to locate the prepared tree')
    return join(dshHome, PAYLOAD_DIR)
}

/**
 * Reclaim payload trees this plugin no longer uses, and staging trees a killed unpack
 * abandoned. Only content-addressed version directories other than `keepName`, and only
 * `.unpacking-*` siblings, are candidates; a version is kept for a grace period so a
 * long-running session that still holds the previous tree is never cut out from under.
 * @param {string} base - the payload directory holding prepared trees.
 * @param {string} keepName - the version in use, never removed.
 * @param {{ now?: number, stagingTtlMs?: number, versionGraceMs?: number }} [options]
 * @returns {Promise<{ removedStaging: string[], removedVersions: string[] }>}
 */
export async function reclaimPayloadSiblings(base, keepName, { now = Date.now(), stagingTtlMs = PAYLOAD_STAGING_TTL_MS, versionGraceMs = PAYLOAD_VERSION_GRACE_MS } = {}) {
    const removedStaging = [], removedVersions = []
    let entries
    try { entries = readdirSync(base, { withFileTypes: true }) } catch { return { removedStaging, removedVersions } }
    for (const entry of entries) {
        if (!entry.isDirectory()) continue
        const staging = entry.name.startsWith('.unpacking-')
        const superseded = PREPARED_NAME.test(entry.name) && entry.name !== keepName
        if (!staging && !superseded) continue
        const absolute = join(base, entry.name)
        let ageMs
        try { ageMs = now - statSync(absolute).mtimeMs } catch { continue }
        if (ageMs < (staging ? stagingTtlMs : versionGraceMs)) continue
        try { await rm(absolute, { recursive: true, force: true }) } catch { continue }
        if (staging) removedStaging.push(entry.name)
        else removedVersions.push(entry.name)
    }
    return { removedStaging, removedVersions }
}
