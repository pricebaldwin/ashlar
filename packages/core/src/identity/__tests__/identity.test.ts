import { describe, expect, it } from 'vitest'
import {
  type BlockRef,
  bumpVersion,
  FIRST_BASE,
  formatBlockRef,
  parseBlockRef,
} from '../index.ts'

describe('parseBlockRef', () => {
  const accepted: [string, BlockRef][] = [
    ['ui', { type: 'library', library: 'ui' }],
    ['ui.button', { type: 'block', library: 'ui', block: 'button' }],
    [
      'ui.button@1.0.3',
      { type: 'block', library: 'ui', block: 'button', version: '1.0.3' },
    ],
    [
      'my-lib.date-grid@2.0.0-beta.1',
      {
        type: 'block',
        library: 'my-lib',
        block: 'date-grid',
        version: '2.0.0-beta.1',
      },
    ],
    ['@acme/ui.button', { type: 'block', library: 'ui', block: 'button' }],
    [
      '@acme/ui.button@1.0.3',
      { type: 'block', library: 'ui', block: 'button', version: '1.0.3' },
    ],
    ['  ui.button  ', { type: 'block', library: 'ui', block: 'button' }],
  ]
  it.each(accepted)('reads %s', (text, ref) => {
    expect(parseBlockRef(text, '@acme')).toEqual(ref)
  })

  const rejected: [string, string][] = [
    ['ui/button', 'like ui.button'],
    ['@other/ui.button', "in scope @other, but this universe's scope is @acme"],
    ['@acme/ui', 'a full name is @acme/<library>.<block>'],
    ['@acme', 'a full name is @acme/<library>.<block>'],
    ['ui@1.0.0', 'a library has no version'],
    ['ui.button@v1.0.0', 'versions are exact'],
    ['ui.button@1.0', 'versions are exact'],
    ['ui.button@1.0.0+build', 'versions are exact'],
    ['ui.button@', 'versions are exact'],
    ['UI.button', 'lowercase letters'],
    ['ui.', 'lowercase letters'],
    ['ui.button.extra', 'lowercase letters'],
    ['', 'lowercase letters'],
  ]
  it.each(rejected)('refuses %j', (text, why) => {
    expect(() => parseBlockRef(text, '@acme')).toThrow(why)
  })

  it('formats what it reads', () => {
    for (const text of ['ui', 'ui.button', 'ui.button@1.0.3']) {
      expect(formatBlockRef(parseBlockRef(text, '@acme'))).toBe(text)
    }
  })

  describe('with a default library', () => {
    const inDefault: [string, BlockRef][] = [
      ['.button', { type: 'block', library: 'ui', block: 'button' }],
      [
        '.button@1.0.3',
        { type: 'block', library: 'ui', block: 'button', version: '1.0.3' },
      ],
      ['  .button  ', { type: 'block', library: 'ui', block: 'button' }],
      ['forms', { type: 'library', library: 'forms' }],
      ['forms.field', { type: 'block', library: 'forms', block: 'field' }],
    ]
    it.each(inDefault)('reads %s', (text, ref) => {
      expect(parseBlockRef(text, '@acme', 'ui')).toEqual(ref)
    })

    const refused: [string, string][] = [
      ['.', 'lowercase letters'],
      ['.Button', 'lowercase letters'],
      ['.button.extra', 'lowercase letters'],
      ['.button@1.0', 'versions are exact'],
      ['@acme/.button', 'lowercase letters'],
    ]
    it.each(refused)('refuses %j', (text, why) => {
      expect(() => parseBlockRef(text, '@acme', 'ui')).toThrow(why)
    })
  })

  it('refuses a leading dot without a default library', () => {
    expect(() => parseBlockRef('.button', '@acme')).toThrow(
      '".button": a leading dot means a block in the workspace\'s default library, and there is none here. Set one with `ash init --library <library>`, or write the block as library.button.',
    )
  })
})

describe('bumpVersion', () => {
  it('gives a new block its first version from 0.0.0', () => {
    expect(bumpVersion(FIRST_BASE, 'patch')).toBe('0.0.1')
    expect(bumpVersion(FIRST_BASE, 'minor')).toBe('0.1.0')
    expect(bumpVersion(FIRST_BASE, 'major')).toBe('1.0.0')
  })

  it('bumps from a base', () => {
    expect(bumpVersion('1.2.3', 'patch')).toBe('1.2.4')
    expect(bumpVersion('1.2.3', 'minor')).toBe('1.3.0')
    expect(bumpVersion('1.2.3', 'major')).toBe('2.0.0')
  })
})
