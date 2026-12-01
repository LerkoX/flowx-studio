// 有界 LRU 缓存（模块级缓存上限）回归测试
import { describe, it, expect } from 'vitest'
import { BoundedCache } from '@/services/boundedCache'

describe('BoundedCache', () => {
  it('超过上限时淘汰最久未使用的条目', () => {
    const cache = new BoundedCache<string, number>(2)
    cache.set('a', 1)
    cache.set('b', 2)
    cache.set('c', 3)
    expect(cache.size).toBe(2)
    expect(cache.has('a')).toBe(false)
    expect(cache.get('b')).toBe(2)
    expect(cache.get('c')).toBe(3)
  })

  it('get 命中会刷新 LRU 顺序（最近使用的不被淘汰）', () => {
    const cache = new BoundedCache<string, number>(2)
    cache.set('a', 1)
    cache.set('b', 2)
    cache.get('a') // a 变成最近使用
    cache.set('c', 3)
    expect(cache.has('a')).toBe(true)
    expect(cache.has('b')).toBe(false)
  })

  it('重复 set 不增加条目数', () => {
    const cache = new BoundedCache<string, number>(2)
    cache.set('a', 1)
    cache.set('a', 2)
    expect(cache.size).toBe(1)
    expect(cache.get('a')).toBe(2)
  })

  it('keys 按最旧→最新返回，便于按前缀清理旧版本', () => {
    const cache = new BoundedCache<string, number>(5)
    cache.set('/ui/widget.js?v=1', 1)
    cache.set('/ui/widget.js?v=2', 2)
    expect(cache.keys()).toEqual(['/ui/widget.js?v=1', '/ui/widget.js?v=2'])
    cache.delete('/ui/widget.js?v=1')
    expect(cache.keys()).toEqual(['/ui/widget.js?v=2'])
  })

  it('非法上限退化为 1（永不无界）', () => {
    const cache = new BoundedCache<string, number>(Number.NaN)
    cache.set('a', 1)
    cache.set('b', 2)
    expect(cache.size).toBe(1)
  })
})
