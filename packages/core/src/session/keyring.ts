/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

/**
 * Secret storage behind one interface, with no native modules (so Bun single binaries work):
 * macOS Keychain through `security`, Linux Secret Service through `secret-tool`, Windows through
 * DPAPI via PowerShell, and a 0600 file for headless hosts or when QQQ_KEYRING=file.
 */

import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { configDir, writeFileAtomic } from './profiles.js'

const run = promisify(execFile)

export interface SecretStore {
  readonly kind: string
  get(account: string): Promise<string | undefined>
  set(account: string, secret: string): Promise<void>
  delete(account: string): Promise<boolean>
}

const SERVICE = 'qqq'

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

/** macOS Keychain. */
export class KeychainStore implements SecretStore {
  readonly kind = 'macos-keychain'
  async get(account: string): Promise<string | undefined> {
    try {
      const { stdout } = await run('security', ['find-generic-password', '-s', SERVICE, '-a', account, '-w'])
      return stdout.replace(/\n$/, '')
    } catch {
      return undefined
    }
  }
  async set(account: string, secret: string): Promise<void> {
    await run('security', ['add-generic-password', '-U', '-s', SERVICE, '-a', account, '-l', `qqq: ${account}`, '-w', secret])
  }
  async delete(account: string): Promise<boolean> {
    try {
      await run('security', ['delete-generic-password', '-s', SERVICE, '-a', account])
      return true
    } catch {
      return false
    }
  }
}

/** Linux Secret Service (GNOME Keyring, KWallet via the portal) through secret-tool. */
export class SecretServiceStore implements SecretStore {
  readonly kind = 'secret-service'
  async get(account: string): Promise<string | undefined> {
    try {
      const { stdout } = await run('secret-tool', ['lookup', 'service', SERVICE, 'account', account])
      return stdout === '' ? undefined : stdout
    } catch {
      return undefined
    }
  }
  async set(account: string, secret: string): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const child = execFile('secret-tool', ['store', '--label', `qqq: ${account}`, 'service', SERVICE, 'account', account], (error) => (error ? reject(error) : resolve()))
      child.stdin?.end(secret)
    })
  }
  async delete(account: string): Promise<boolean> {
    try {
      await run('secret-tool', ['clear', 'service', SERVICE, 'account', account])
      return true
    } catch {
      return false
    }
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
  constructor(private readonly file = join(configDir(), 'secrets.dpapi.json')) {}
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
    const had = Object.hasOwn(data, account)
    delete data[account]
    this.write(data)
    return had
  }
}

/** A JSON file, mode 0600: the fallback, and the choice for CI and headless hosts. */
export class FileStore implements SecretStore {
  readonly kind = 'file'
  constructor(private readonly file = join(configDir(), 'secrets.json')) {}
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
    const had = Object.hasOwn(data, account)
    delete data[account]
    this.write(data)
    return had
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
