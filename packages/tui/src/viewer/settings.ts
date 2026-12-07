/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

/** The Image display setting: saved in the config file's ui section (ui.images), like the theme and the mouse. */

import { readConfig, writeConfig } from '@qrun-io/qqq-core'
import type { AppStore } from '../store'
import { IMAGE_SETTINGS, detectImageSupport, parseImageSetting, type ImageSetting } from './images'
import { viewerPorts } from './ports'

export function readImageSetting(env: NodeJS.ProcessEnv = process.env): ImageSetting {
  try {
    return parseImageSetting((readConfig(env).ui as { images?: unknown } | undefined)?.images)
  } catch {
    return 'auto'
  }
}

export function writeImageSetting(value: ImageSetting, env: NodeJS.ProcessEnv = process.env): void {
  const config = readConfig(env)
  config.ui = { ...config.ui, images: value } as typeof config.ui
  writeConfig(config, env)
}

/** One line for the Settings entry and the command's answer: the setting and what auto finds here. */
export function describeImages(setting: ImageSetting = readImageSetting()): string {
  const support = detectImageSupport(viewerPorts.env(), setting)
  return setting === 'auto' ? `auto: ${support.note}` : support.note
}

/** Settings > Image display and `:images auto|kitty|iterm|off`: saved for next time. */
export function setImageSetting(store: AppStore, value: string | undefined, fail: (text: string) => void = (t) => store.flash(t, 'error')): void {
  if (value === undefined) return store.flash(`Image display: ${describeImages()}`)
  if (!IMAGE_SETTINGS.includes(value as ImageSetting)) return fail(`images ${IMAGE_SETTINGS.join('|')}`)
  try {
    writeImageSetting(value as ImageSetting)
  } catch (e) {
    return store.error(e)
  }
  store.flash(`Image display ${value} (saved) · ${describeImages(value as ImageSetting)}`)
}
