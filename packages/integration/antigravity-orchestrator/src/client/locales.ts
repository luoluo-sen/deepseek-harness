/**
 * Localized copy for the Antigravity Settings section.
 * @module @deepseek-ai/dsh-antigravity-orchestrator/client/locales
 */

/** Simplified Chinese dictionary for the Antigravity Settings entry. */
export const zh = {
  nav: 'AGY',
  title: 'Antigravity 控制面',
  description: '正在跳转到 Antigravity 管理控制台...',
  openDirectly: '如果页面未自动跳转，请点击此处直接前往。',
}

/** English dictionary for the Antigravity Settings entry. */
export const en = {
  nav: 'AGY',
  title: 'Antigravity Control Plane',
  description: 'Redirecting to Antigravity management console...',
  openDirectly: 'If the page does not redirect automatically, click here to proceed.',
}

/** Dictionary keys for Antigravity Settings copy. */
export type AgySettingsKey = keyof typeof zh

/** Namespace key for the Antigravity Settings locale dictionary. */
export const NS = 'settings.agy'
