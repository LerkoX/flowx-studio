import { describe, it, expect } from 'vitest'
import { withImageThumb, CANVAS_THUMB_WIDTH } from './mediaThumb'

const mediaImg = '/api/v1/media/file?path=%2Fdata%2Fframe.png'
const mediaJpg = '/api/v1/media/file?path=%2Fdata%2Fa.jpg'
const mediaVideo = '/api/v1/media/file?path=%2Fdata%2Fout.mp4'
const mediaGif = '/api/v1/media/file?path=%2Fdata%2Fanim.gif'

describe('withImageThumb', () => {
  it('media/file 图片 URL 追加默认宽度 768', () => {
    expect(withImageThumb(mediaImg)).toBe(`${mediaImg}&w=${CANVAS_THUMB_WIDTH}`)
    expect(withImageThumb(mediaJpg)).toBe(`${mediaJpg}&w=768`)
  })

  it('自定义宽度', () => {
    expect(withImageThumb(mediaImg, 320)).toBe(`${mediaImg}&w=320`)
  })

  it('视频 / gif / 非媒体 URL 不改写', () => {
    expect(withImageThumb(mediaVideo)).toBe(mediaVideo)
    expect(withImageThumb(mediaGif)).toBe(mediaGif)
    expect(withImageThumb('https://example.com/x.png')).toBe('https://example.com/x.png')
  })

  it('已带 w 参数不重复追加', () => {
    const url = `${mediaImg}&w=256`
    expect(withImageThumb(url)).toBe(url)
  })

  it('null/undefined/空串原样返回', () => {
    expect(withImageThumb(null)).toBeNull()
    expect(withImageThumb(undefined)).toBeUndefined()
    expect(withImageThumb('')).toBe('')
  })
})
