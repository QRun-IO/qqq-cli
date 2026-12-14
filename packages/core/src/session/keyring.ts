/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

/**
 * Secret storage behind one interface, with no native modules (so Bun single binaries work):
 * macOS Keychain through `security`, Linux Secret Service through `secret-tool`, Windows through
 * DPAPI via PowerShell, and a 0600 file for headless hosts or when QQQ_KEYRING=file.
 */

import { execFile, spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { configDir, writeFileAtomic } from './profiles.js'

export interface SecretStore {
  readonly kind: string
  get(account: string): Promise<string | undefined>
  set(account: string, secret: string): Promise<void>
  /**
   * Removes the account's secret and checks it is gone: true when it was there and is now
   * removed, false when there was none. Throws {@link SecretStoreError} when the store failed or
   * the secret is still there, so a failed removal never reads as "absent".
   */
  delete(account: string): Promise<boolean>
}

const SERVICE = 'qqq'

/** A secret store that failed (its tool refused, or a removal did not take). Messages never carry secrets. */
export class SecretStoreError extends Error {}

/** What a command run by a store returned; `code` is -1 when the command could not start. */
export interface CommandResult { code: number; stdout: string; stderr: string }

/**
 * Runs a store's command line tool. Secrets go only through `input` (stdin), never `args`, so they
 * do not show in the process list. Never rejects: a failed start is `code: -1`.
 */
export type CommandRunner = (command: string, args: string[], options?: { input?: string; timeoutMillis?: number }) => Promise<CommandResult>

/** The real {@link CommandRunner} (child_process.spawn, stdin piped). */
export const defaultCommandRunner: CommandRunner = (command, args, options = {}) => new Promise<CommandResult>((resolve) => {
  let stdout = ''
  let stderr = ''
  let child: ReturnType<typeof spawn>
  try {
    child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, timeout: options.timeoutMillis ?? 15000 })
  } catch {
    resolve({ code: -1, stdout, stderr })
    return
  }
  child.stdout?.on('data', (d: Buffer) => { stdout += d.toString('utf8') })
  child.stderr?.on('data', (d: Buffer) => { stderr += d.toString('utf8') })
  child.on('error', () => resolve({ code: -1, stdout, stderr }))
  child.on('close', (code) => resolve({ code: code ?? -1, stdout, stderr }))
  child.stdin?.on('error', () => undefined)
  child.stdin?.end(options.input ?? '', 'utf8')
})

/** A secrets file that is not valid JSON: refused, so saving one sign-in never wipes the others. */
export class SecretFileError extends Error {}

function readSecretsFile(file: string): Record<string, string> {
  if (!existsSync(file)) return {}
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, string>
  } catch {
    // reported below
  }
  throw new SecretFileError(`${file} is not a valid secrets file; fix or remove it (sign in again afterwards)`)
}

/** macOS `security`: the item could not be found (errSecItemNotFound). */
export const KEYCHAIN_NOT_FOUND = 44

/**
 * One argument of a `security -i` command line: refused when it holds a control character (a
 * line delimiter \r, \n or \0 would start another command), a quote or a backslash; otherwise
 * double-quoted. Only names (service, account, label) go through it; secret data goes as hex (-X).
 */
export function keychainCommandArg(value: string): string {
  if (value === '' || /[\u0000-\u001f\u007f"'\\]/.test(value)) throw new SecretStoreError('The keyring account name contains characters the macOS Keychain command line cannot take (control characters, quotes or backslashes)')
  return `"${value}"`
}

/**
 * macOS Keychain through `security`. A secret never goes on a command line (where `ps` shows it):
 * storing runs `security -i` and writes `add-generic-password … -X <hex>` to its standard input,
 * then reads the item back to check it. Errors never include the tool's output.
 */
export class KeychainStore implements SecretStore {
  readonly kind = 'macos-keychain'
  constructor(private readonly runner: CommandRunner = defaultCommandRunner) {}
  async get(account: string): Promise<string | undefined> {
    const r = await this.runner('security', ['find-generic-password', '-s', SERVICE, '-a', account, '-w'])
    return r.code === 0 ? r.stdout.replace(/\n$/, '') : undefined
  }
  async set(account: string, secret: string): Promise<void> {
    const hex = Buffer.from(secret, 'utf8').toString('hex')
    const line = ['add-generic-password', '-U', '-s', keychainCommandArg(SERVICE), '-a', keychainCommandArg(account), '-l', keychainCommandArg(`qqq: ${account}`), '-X', hex].join(' ')
    const r = await this.runner('security', ['-i'], { input: `${line}\n` })
    if (r.code !== 0 || r.stderr.trim() !== '') throw new SecretStoreError(`The macOS Keychain did not store the sign-in (security exited ${r.code})`)
    const stored = await this.get(account)
    // `find-generic-password -w` prints data that is not plain text as hex
    if (stored !== secret && stored !== hex) throw new SecretStoreError('The macOS Keychain did not keep the sign-in (reading it back did not match)')
  }
  async delete(account: string): Promise<boolean> {
    let removed = false
    // one item per call; duplicates (from older versions) are removed too, a few at most
    for (let i = 0; i < 5; i++) {
      const r = await this.runner('security', ['delete-generic-password', '-s', SERVICE, '-a', account])
      if (r.code === KEYCHAIN_NOT_FOUND) return removed
      if (r.code !== 0) throw new SecretStoreError(`The macOS Keychain did not remove the sign-in (security exited ${r.code})`)
      removed = true
      const check = await this.runner('security', ['find-generic-password', '-s', SERVICE, '-a', account])
      if (check.code === KEYCHAIN_NOT_FOUND) return true
      if (check.code !== 0) throw new SecretStoreError(`The macOS Keychain could not confirm the sign-in was removed (security exited ${check.code})`)
    }
    throw new SecretStoreError('The macOS Keychain still holds the sign-in after removing it')
  }
}

/** Linux Secret Service (GNOME Keyring, KWallet via the portal) through secret-tool; the secret goes on stdin. */
export class SecretServiceStore implements SecretStore {
  readonly kind = 'secret-service'
  constructor(private readonly runner: CommandRunner = defaultCommandRunner) {}
  async get(account: string): Promise<string | undefined> {
    const r = await this.runner('secret-tool', ['lookup', 'service', SERVICE, 'account', account])
    return r.code === 0 && r.stdout !== '' ? r.stdout : undefined
  }
  async set(account: string, secret: string): Promise<void> {
    const r = await this.runner('secret-tool', ['store', '--label', `qqq: ${account}`, 'service', SERVICE, 'account', account], { input: secret })
    if (r.code !== 0) throw new SecretStoreError(`The Secret Service did not store the sign-in (secret-tool exited ${r.code})`)
  }
  async delete(account: string): Promise<boolean> {
    const had = (await this.get(account)) !== undefined
    const r = await this.runner('secret-tool', ['clear', 'service', SERVICE, 'account', account])
    if (r.code !== 0 && had) throw new SecretStoreError(`The Secret Service did not remove the sign-in (secret-tool exited ${r.code})`)
    if ((await this.get(account)) !== undefined) throw new SecretStoreError('The Secret Service still holds the sign-in after removing it')
    return had
  }
}

/** Resolves the PowerShell executable safely on Windows (avoids CWD hijacking and works with pwsh-only hosts). */
export function resolveWindowsPowerShell(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.QQQ_POWERSHELL) return env.QQQ_POWERSHELL
  const sysRoot = env.SystemRoot ?? env.SYSTEMROOT ?? 'C:\\Windows'
  const builtIn = join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  if (existsSync(builtIn)) return builtIn
  return commandPath('powershell', env) ?? commandPath('pwsh', env)
}

/** Windows: a file whose values are protected with DPAPI for the current user (PowerShell). */
export class DpapiFileStore implements SecretStore {
  readonly kind = 'windows-dpapi'
  constructor(readonly file = join(configDir(), 'secrets.dpapi.json')) {}
  private read(): Record<string, string> {
    return readSecretsFile(this.file)
  }
  private write(data: Record<string, string>): void {
    writeFileAtomic(this.file, JSON.stringify(data, null, 2))
  }
  private async ps(script: string, input: string): Promise<string> {
    const shell = resolveWindowsPowerShell(process.env) ?? 'powershell.exe'
    // Read/write UTF-8 bytes directly on the standard streams without touching [Console]::InputEncoding
    // or OutputEncoding, which call SetConsoleCP and throw "The handle is invalid" when headless.
    const command = "$ErrorActionPreference = 'Stop'; "
      + '$qqqUtf8 = [Text.UTF8Encoding]::new($false); '
      + '$qqqSecretInput = [IO.StreamReader]::new([Console]::OpenStandardInput(), $qqqUtf8).ReadToEnd(); '
      + '$qqqResult = & { ' + script.replace('$INPUT', '$qqqSecretInput') + ' }; '
      + '$qqqBytes = $qqqUtf8.GetBytes((ConvertTo-Json -InputObject $qqqResult -Compress)); '
      + '$qqqOut = [Console]::OpenStandardOutput(); $qqqOut.Write($qqqBytes, 0, $qqqBytes.Length); $qqqOut.Flush()'
    return new Promise<string>((resolve, reject) => {
      const failed = () => reject(new Error('Windows credential protection failed; check PowerShell and your Windows profile'))
      // Started from PowerShell 7, the inherited PSModulePath names PowerShell 7's modules, and Windows PowerShell 5.1
      // then cannot load Microsoft.PowerShell.Security (ConvertTo-SecureString). Without it, each shell uses its own.
      const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== 'PSMODULEPATH'))
      const child = execFile(shell, ['-NoProfile', '-NonInteractive', '-Command', command], { timeout: 15000, env, windowsHide: true }, (error, stdout) => {
        if (error) { failed(); return }
        try {
          const result: unknown = JSON.parse(stdout.trim())
          if (typeof result !== 'string') { failed(); return }
          resolve(result)
        } catch { failed() }
      })
      child.stdin?.on('error', failed)
      child.stdin?.end(input, 'utf8')
    })
  }
  async get(account: string): Promise<string | undefined> {
    const data = this.read()
    if (!Object.hasOwn(data, account)) return undefined
    const blob = data[account]
    if (blob === '') return ''
    if (!blob) return undefined
    return this.ps('$s = ConvertTo-SecureString -String $INPUT; $p = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($s); try { [System.Runtime.InteropServices.Marshal]::PtrToStringBSTR($p) } finally { [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($p); $s.Dispose() }', blob)
  }
  async set(account: string, secret: string): Promise<void> {
    const blob = secret === '' ? '' : await this.ps('ConvertTo-SecureString -String $INPUT -AsPlainText -Force | ConvertFrom-SecureString', secret)
    const data = this.read()
    data[account] = blob
    this.write(data)
  }
  async delete(account: string): Promise<boolean> {
    const data = this.read()
    if (!Object.hasOwn(data, account)) return false
    delete data[account]
    this.write(data)
    if (Object.hasOwn(this.read(), account)) throw new SecretStoreError(`${this.file} still holds the sign-in after removing it`)
    return true
  }
}

/** A JSON file, mode 0600: the fallback, and the choice for CI and headless hosts. */
export class FileStore implements SecretStore {
  readonly kind = 'file'
  constructor(readonly file = join(configDir(), 'secrets.json')) {}
  private read(): Record<string, string> {
    return readSecretsFile(this.file)
  }
  private write(data: Record<string, string>): void {
    writeFileAtomic(this.file, JSON.stringify(data, null, 2), { mode: 0o600 })
  }
  async get(account: string): Promise<string | undefined> {
    const data = this.read()
    return Object.hasOwn(data, account) ? data[account] : undefined
  }
  async set(account: string, secret: string): Promise<void> {
    const data = this.read()
    data[account] = secret
    this.write(data)
  }
  async delete(account: string): Promise<boolean> {
    const data = this.read()
    if (!Object.hasOwn(data, account)) return false
    delete data[account]
    this.write(data)
    if (Object.hasOwn(this.read(), account)) throw new SecretStoreError(`${this.file} still holds the sign-in after removing it`)
    return true
  }
}

function commandPath(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const pathVal = env.PATH ?? env.Path ?? ''
  const dirs = pathVal.split(process.platform === 'win32' ? ';' : ':').filter(Boolean)
  const names = process.platform === 'win32' ? [`${name}.exe`, `${name}.cmd`, name] : [name]
  for (const d of dirs) {
    for (const n of names) {
      const candidate = join(d, n)
      if (existsSync(candidate)) return candidate
    }
  }
  return undefined
}

function commandExists(name: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(commandPath(name, env))
}

/**
 * The secret store for this host: QQQ_KEYRING=file|keychain|secret-service|dpapi forces one;
 * otherwise the platform's, falling back to the file when its tool is absent.
 */
export function defaultSecretStore(env: NodeJS.ProcessEnv = process.env): SecretStore {
  const forced = env.QQQ_KEYRING
  if (forced === 'file') return new FileStore()
  if (forced === 'keychain') return new KeychainStore()
  if (forced === 'secret-service') return new SecretServiceStore()
  if (forced === 'dpapi') return new DpapiFileStore()
  if (process.platform === 'darwin' && commandExists('security', env)) return new KeychainStore()
  if (process.platform === 'linux' && commandExists('secret-tool', env) && (env.DBUS_SESSION_BUS_ADDRESS || env.XDG_RUNTIME_DIR)) return new SecretServiceStore()
  if (process.platform === 'win32' && resolveWindowsPowerShell(env)) return new DpapiFileStore()
  return new FileStore()
}
