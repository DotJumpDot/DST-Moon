#!/usr/bin/env node
/**
 * Restore the single-instance layout: every @deepseek-ai package the profile
 * shares with the running dsh host must be a directory junction to the host's
 * bundled copy, not a second pnpm-installed copy.
 *
 * Why: dsh services are process singletons. A duplicate core package (notably
 * dsh-tools) instantiates a second tools registry, so per-agent tool scopes
 * collapse into the global registry and two plugins registering the same tool
 * name ("send_message", "read", ...) abort agent creation. The family restore
 * convention fixes this by junctioning the host copies after every install.
 *
 * Scope:
 *   - replaces real profile copies of @deepseek-ai packages that the host ships
 *   - creates host junctions for packages the liangshen preset names but a
 *     fresh install (autoInstallPeers=false) does not materialize
 *   - never touches the forked engine packages (they are the product)
 *
 * Usage: node scripts/restore-junctions.mjs [--profile <name>] [--dry-run]
 * Env:   DSH_HOST_PACKAGES=<dir> overrides host package discovery
 */
import { execSync } from 'node:child_process'
import { existsSync, lstatSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const FORK_PACKAGES = new Set([
  'dsh-experimental-agent-team',
  'dsh-experimental-agent-team-profile',
  'dsh-experimental-client-ui-agent-team',
  'dsh-experimental-tool-agent-team',
])

const argv = process.argv.slice(2)
const dryRun = argv.includes('--dry-run')
const profileFlag = argv.indexOf('--profile')
const profile = profileFlag >= 0 ? argv[profileFlag + 1] : 'dst-moon'
if (profile === undefined || profile.startsWith('--')) {
  console.error('usage: node scripts/restore-junctions.mjs [--profile <name>] [--dry-run]')
  process.exit(2)
}

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const profilePackages = join(homedir(), '.dsh', 'profiles', profile, 'node_modules', '@deepseek-ai')

function hostPackages() {
  if (process.env.DSH_HOST_PACKAGES !== undefined) return process.env.DSH_HOST_PACKAGES
  const globalRoot = execSync('npm root -g', { encoding: 'utf8' }).trim()
  return join(globalRoot, '@deepseek-ai', 'dsh', 'node_modules', '@deepseek-ai')
}

/** Package names the liangshen preset mounts (subpaths collapsed to package). */
function presetPackages() {
  const file = join(repo, 'vendor', 'dsh-tui', 'presets', 'liangshen', 'agent.cordis.yml')
  const text = readFileSync(file, 'utf8')
  const names = new Set()
  for (const match of text.matchAll(/name:\s*'(@deepseek-ai\/[^']+)'/g)) {
    const parts = match[1].split('/')
    names.add(parts[1])
  }
  return names
}

/** Every real @deepseek-ai directory currently installed in the profile. */
function installedPackages() {
  if (!existsSync(profilePackages)) return []
  return readdirSync(profilePackages, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
    .map((entry) => entry.name)
}

const host = hostPackages()
const wanted = new Set([...installedPackages(), ...presetPackages()])
let linked = 0
let replaced = 0
let kept = 0
let missing = 0

for (const name of [...wanted].sort()) {
  if (FORK_PACKAGES.has(name)) {
    kept += 1
    continue
  }
  const target = join(host, name)
  const link = join(profilePackages, name)
  if (!existsSync(join(target, 'package.json'))) {
    console.log(`skip ${name}: not bundled by the host`)
    missing += 1
    continue
  }
  let stat
  try {
    stat = lstatSync(link)
  } catch {
    stat = undefined
  }
  if (stat?.isSymbolicLink()) {
    kept += 1
    continue
  }
  if (dryRun) {
    console.log(`${stat === undefined ? 'create' : 'replace'} junction @deepseek-ai/${name}`)
    continue
  }
  if (stat !== undefined) {
    const backup = `${link}.real-backup`
    rmSync(backup, { recursive: true, force: true })
    renameSync(link, backup)
    replaced += 1
  } else {
    linked += 1
  }
  symlinkSync(target, link, 'junction')
}

console.log(
  dryRun
    ? `dry run: ${wanted.size} packages inspected`
    : `junctions: ${kept} already linked, ${linked} created, ${replaced} replaced, ${missing} skipped (host does not ship them)`,
)
