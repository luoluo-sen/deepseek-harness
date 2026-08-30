// @vitest-environment jsdom

import { Context } from '@deepseek-ai/cordis'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { setAgyRouteGlobal } from '../src/dashboard-route.ts'
import { AgySection, type AgySectionProps } from '../src/client/AgySection.tsx'
import { apply, inject } from '../src/client/index.ts'
import { en, NS, zh, type AgySettingsKey } from '../src/client/locales.ts'
import { navigateToAgy, resolveAgyUrl } from '../src/client/url.ts'

afterEach(() => {
  cleanup()
  setAgyRouteGlobal(undefined)
})

describe('AGY dashboard navigation', () => {
  it('resolves the default route on the current origin', () => {
    expect(resolveAgyUrl('http://localhost:3000/some/path?foo=1#hash'))
      .toBe('http://localhost:3000/agy/')
    expect(resolveAgyUrl('https://example.internal:8443/chat'))
      .toBe('https://example.internal:8443/agy/')
  })

  it('uses the Host-projected route prefix', () => {
    ;setAgyRouteGlobal('/custom-agy')
    expect(resolveAgyUrl('http://localhost:3000/chat')).toBe('http://localhost:3000/custom-agy/')
  })

  it('normalizes an explicit route override', () => {
    expect(resolveAgyUrl('http://localhost:3000', 'nested/agy/'))
      .toBe('http://localhost:3000/nested/agy/')
  })

  it('uses location.assign so browser Back returns to the GUI', () => {
    const assign = vi.fn()
    navigateToAgy('http://localhost:3000/agy/', { assign, href: '' })
    expect(assign).toHaveBeenCalledWith('http://localhost:3000/agy/')
  })

  it('falls back to assigning href for a minimal location adapter', () => {
    const locationObject = { href: 'http://localhost:3000/' }
    navigateToAgy('http://localhost:3000/agy/', locationObject as never)
    expect(locationObject.href).toBe('http://localhost:3000/agy/')
  })
})

describe('AgySection', () => {
  const t = (key: AgySettingsKey) => zh[key]

  it('closes and navigates once when activated', () => {
    const close = vi.fn()
    const navigate = vi.fn()
    const targetUrl = 'http://localhost:3000/agy/'
    const { rerender } = render(
      <AgySection {...({ close, t, navigate, targetUrl } as unknown as AgySectionProps)} />,
    )

    expect(close).toHaveBeenCalledOnce()
    expect(navigate).toHaveBeenCalledOnce()
    expect(navigate).toHaveBeenCalledWith(targetUrl)

    rerender(<AgySection {...({ close, t, navigate, targetUrl } as unknown as AgySectionProps)} />)
    expect(close).toHaveBeenCalledOnce()
    expect(navigate).toHaveBeenCalledOnce()
  })

  it('renders localized status and a native-link fallback', () => {
    const targetUrl = 'http://localhost:3000/agy/'
    render(<AgySection {...({ close: vi.fn(), t, navigate: vi.fn(), targetUrl } as unknown as AgySectionProps)} />)

    expect(screen.getByRole('status').getAttribute('aria-live')).toBe('polite')
    expect(screen.getByText(zh.title)).toBeTruthy()
    expect(screen.getByText(zh.description)).toBeTruthy()
    expect(screen.getByRole('link', { name: zh.openDirectly }).getAttribute('href')).toBe(targetUrl)
  })

  it('supports the English dictionary', () => {
    const translate = (key: AgySettingsKey) => en[key]
    render(
      <AgySection {...({
        close: vi.fn(),
        t: translate,
        navigate: vi.fn(),
        targetUrl: 'http://localhost:3000/agy/',
      } as unknown as AgySectionProps)} />,
    )
    expect(screen.getByText(en.title)).toBeTruthy()
    expect(screen.getByText(en.description)).toBeTruthy()
  })
})

describe('Antigravity client plugin', () => {
  async function clientContext() {
    const ctx = new Context()
    await ctx.plugin(SlotRegistry).await()
    const dictionaries = new Map<string, unknown>()
    let active = 'zh'
    ctx.provide('locale', {
      register: (namespace: string, value: unknown) => {
        dictionaries.set(namespace, value)
        return () => { dictionaries.delete(namespace) }
      },
      bind: () => (key: keyof typeof zh) => (active === 'zh' ? zh[key] : en[key]),
      getSnapshot: () => ({ active, locales: ['zh', 'en'], revision: 0 }),
      subscribe: () => () => {},
    } as never)
    const slots = ctx.get('slots') as SlotRegistry
    slots.register(
      { name: 'root', children: { 'settings.section': { kind: 'list', scope: 'root' } } } as never,
      () => null,
    )
    return { ctx, dictionaries, slots, useEnglish: () => { active = 'en' } }
  }

  it('declares the slot and locale module dependencies', () => {
    expect(inject).toEqual(['slots', 'locale'])
  })

  it('registers a localized AGY settings section in order', async () => {
    const { ctx, dictionaries, slots, useEnglish } = await clientContext()
    await ctx.plugin({ inject: [...inject], apply }).await()

    expect(dictionaries.get(NS)).toEqual({ zh, en })
    const entry = slots.entries('settings.section').find(candidate => candidate.options.id === 'agy')
    expect(entry?.options).toMatchObject({ id: 'agy', order: 30 })
    expect(entry?.component).toBe(AgySection)
    const label = entry?.options.label as () => string
    expect(label()).toBe('AGY')
    useEnglish()
    expect(label()).toBe('AGY')
  })

  it('removes the entry and dictionary with its fiber', async () => {
    const { ctx, dictionaries, slots } = await clientContext()
    const fiber = ctx.plugin({ inject: [...inject], apply })
    await fiber.await()
    expect(slots.entries('settings.section').some(entry => entry.options.id === 'agy')).toBe(true)

    await fiber.dispose()
    expect(slots.entries('settings.section').some(entry => entry.options.id === 'agy')).toBe(false)
    expect(dictionaries.get(NS)).toBeUndefined()
  })
})
