import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const listeners = {}
const on = (name) => ({ addListener: (fn) => (listeners[name] = fn) })

function installChrome() {
  globalThis.chrome = {
    runtime: {
      onInstalled: on('installed'),
      openOptionsPage: vi.fn(),
      getURL: (path) => `chrome-extension://dev-play/${path}`,
    },
    action: { onClicked: on('actionClicked') },
    omnibox: {
      setDefaultSuggestion: vi.fn(),
      onInputChanged: on('inputChanged'),
      onInputEntered: on('inputEntered'),
    },
    tabs: { update: vi.fn(), create: vi.fn() },
  }
}

beforeEach(async () => {
  vi.resetModules()
  installChrome()
  await import('../index.js')
})

afterEach(() => {
  delete globalThis.chrome
})

const openedUrl = () =>
  chrome.tabs.update.mock.calls[0]?.[0].url ?? chrome.tabs.create.mock.calls[0]?.[0].url

describe('opening the options page', () => {
  it('opens it on first install only', () => {
    listeners.installed({ reason: 'update' })
    expect(chrome.runtime.openOptionsPage).not.toHaveBeenCalled()
    listeners.installed({ reason: 'install' })
    expect(chrome.runtime.openOptionsPage).toHaveBeenCalledOnce()
  })

  it('opens it from the toolbar button', () => {
    listeners.actionClicked()
    expect(chrome.runtime.openOptionsPage).toHaveBeenCalledOnce()
  })
})

describe('omnibox', () => {
  it.each([
    ['hex', 'number'],
    ['sha', 'hash'],
    ['epoch', 'timestamp'],
    ['jwt', 'base64'],
    ['xml', 'json'],
    ['Regex', 'regex'],
    ['  time ', 'timestamp'],
  ])('"%s" opens the %s tool', (input, category) => {
    listeners.inputEntered(input, 'currentTab')
    expect(openedUrl()).toBe(`chrome-extension://dev-play/options.html?category=${category}`)
  })

  it.each(['', 'zzz', '('])('falls back to URL Tools for %j', (input) => {
    listeners.inputEntered(input, 'currentTab')
    expect(openedUrl()).toBe('chrome-extension://dev-play/options.html?category=url')
  })

  it('honours the tab disposition', () => {
    listeners.inputEntered('hash', 'newBackgroundTab')
    expect(chrome.tabs.create).toHaveBeenCalledWith({
      url: 'chrome-extension://dev-play/options.html?category=hash',
      active: false,
    })
    listeners.inputEntered('hash', 'newForegroundTab')
    expect(chrome.tabs.create).toHaveBeenLastCalledWith({
      url: 'chrome-extension://dev-play/options.html?category=hash',
    })
    expect(chrome.tabs.update).not.toHaveBeenCalled()
  })

  it('names the best match as the default suggestion and lists the rest', () => {
    const suggest = vi.fn()
    listeners.inputChanged('decode', suggest)
    expect(chrome.omnibox.setDefaultSuggestion).toHaveBeenLastCalledWith({
      description: 'Open URL Tools',
    })
    expect(suggest).toHaveBeenCalledWith([{ content: 'base64', description: 'Base64 / JWT' }])
  })

  it('resets the default suggestion when nothing matches', () => {
    const suggest = vi.fn()
    listeners.inputChanged('zzz', suggest)
    expect(chrome.omnibox.setDefaultSuggestion).toHaveBeenLastCalledWith({
      description: 'Open Dev Play',
    })
    expect(suggest).toHaveBeenCalledWith([])
  })
})
