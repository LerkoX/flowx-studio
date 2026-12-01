/**
 * 有界 LRU 缓存。
 *
 * 用于模块级的进程内缓存（节点 widget bundle、列表快照等）：模块级 Map/对象
 * 随 store 一起常驻，没有上限时「每次节点包更新换一个 URL」「长时间不刷新页面」
 * 都会让它单调增长（audit data §1.4）。这里统一提供条数上限 + 最久未使用淘汰。
 */
export class BoundedCache<K, V> {
  private readonly maxEntries: number
  private readonly map = new Map<K, V>()

  constructor(maxEntries: number) {
    this.maxEntries = Number.isFinite(maxEntries) ? Math.max(1, Math.floor(maxEntries)) : 1
  }

  get size(): number {
    return this.map.size
  }

  has(key: K): boolean {
    return this.map.has(key)
  }

  /** 命中即刷新 LRU 顺序（Map 保持插入顺序：删掉再插即移到末尾） */
  get(key: K): V | undefined {
    if (!this.map.has(key)) return undefined
    const value = this.map.get(key) as V
    this.map.delete(key)
    this.map.set(key, value)
    return value
  }

  set(key: K, value: V): void {
    if (this.map.has(key)) this.map.delete(key)
    this.map.set(key, value)
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next()
      if (oldest.done) break
      this.map.delete(oldest.value)
    }
  }

  delete(key: K): boolean {
    return this.map.delete(key)
  }

  /** 按插入顺序（最旧 → 最新）返回全部键 */
  keys(): K[] {
    return [...this.map.keys()]
  }

  clear(): void {
    this.map.clear()
  }
}
