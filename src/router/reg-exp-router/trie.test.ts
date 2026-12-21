import { Trie } from './trie'

describe('Trie', () => {
  describe('insert() with a quantifier nested in a custom param pattern', () => {
    it('Should keep a pattern with a multi-digit quantifier and a slash as one param', () => {
      const trie = new Trie()
      trie.insert('/:a{x{12}/y}', false)
      const [regexp, , paramMap] = trie.buildRegExp()
      const m = '/xxxxxxxxxxxx/y'.match(regexp)
      expect(m).not.toBeNull()
      expect(paramMap[0]).toBeDefined()
      expect(m?.[paramMap[0]]).toBe('xxxxxxxxxxxx/y')
      expect('/xxxxxxxxxxxx/z'.match(regexp)).toBeNull()
    })

    it('Should keep a pattern with a ranged quantifier and a slash as one param', () => {
      const trie = new Trie()
      trie.insert('/:a{x{1,20}/y}', false)
      const [regexp, , paramMap] = trie.buildRegExp()
      const m = '/xxx/y'.match(regexp)
      expect(m).not.toBeNull()
      expect(m?.[paramMap[0]]).toBe('xxx/y')
    })
  })
})
