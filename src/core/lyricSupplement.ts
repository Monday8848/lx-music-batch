import musicSdk from '@/utils/musicSdk'
import { toOldMusicInfo } from '@/utils'
import { getOtherSource } from '@/core/music/utils'
import settingState from '@/store/setting/state'
import { log } from '@/utils/log'

/**
 * 歌词补全：当音源没有提供翻译/罗马音时，先尝试从其它音源找现成的，
 * 再退到 DeepSeek 生成。任何一步失败都只返回空串，不影响下载主流程。
 */

const DEEPSEEK_URL = 'https://api.deepseek.com/chat/completions'
// deepseek-chat / deepseek-reasoner 已于 2026-07-24 弃用，这里用当前的 flash 档
const DEEPSEEK_MODEL = 'deepseek-v4-flash'
const CROSS_SOURCE_TIMEOUT = 8 * 1000
const MODEL_TIMEOUT = 25 * 1000
// 跨源歌词与主歌词的时间轴允许的偏差
const ALIGN_TOLERANCE = 500
// 跨源译文至少要有这么多比例能对上主歌词，才认为不是另一个版本
const ALIGN_ACCEPT_RATE = 0.6
// 单次请求的上限，超过就切片，避免长歌词后半段被直接丢弃
const CHUNK_MAX_LINES = 120
const CHUNK_MAX_CHARS = 4500
/** 只标在 AI 生成的那部分歌词头部，换源借来的不标 */
export const AI_LYRIC_TAG = '[by:LX Music Batch · AI 翻译]'

export interface LyricSupplementResult {
  tlyric: string
  rlyric: string
  /** 译文来自其它音源 */
  fromCrossSource: boolean
  /** 译文或罗马音由模型生成 */
  fromModel: boolean
}

interface LrcLine {
  prefix: string
  text: string
  time: number
}

const EMPTY_RESULT: LyricSupplementResult = {
  tlyric: '',
  rlyric: '',
  fromCrossSource: false,
  fromModel: false,
}

const META_TAG = /^\[(ti|ar|al|by|offset|re|ve|length|kana|language):/i
const HAS_KANA = /[\u3040-\u30ff]/
const HAS_HANGUL = /[\uac00-\ud7af]/
const HAS_HAN = /[\u3400-\u9fff]/
const HAS_LATIN = /[a-zA-Z]/

const parseTime = (tag: string) => {
  const match = tag.match(/\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/)
  if (!match) return -1
  const min = Number(match[1])
  const sec = Number(match[2])
  const frac = match[3] ? Number(`0.${match[3]}`) : 0
  return (min * 60 + sec + frac) * 1000
}

const parseLrc = (lrc: string): LrcLine[] => {
  const lines: LrcLine[] = []
  for (const raw of lrc.split(/\r?\n/)) {
    const match = raw.match(/^((?:\[[^\]]+\])+)\s*(.*)$/)
    if (!match) continue
    const tags = match[1]
    // 一行可能挂多个时间标签，取第一个即可，与 mergeLyric 的行为保持一致
    const first = tags.match(/\[[^\]]+\]/)?.[0] ?? ''
    if (META_TAG.test(first)) continue
    const time = parseTime(first)
    if (time < 0) continue
    const text = match[2].trim()
    lines.push({ prefix: first, text, time })
  }
  return lines
}

/** 判断一行是否值得送去翻译：跳过纯符号、纯数字、已经是中文的行 */
const shouldTranslate = (text: string) => {
  if (!text) return false
  const visible = text.replace(/[\s\p{P}\p{S}\d]/gu, '')
  if (!visible) return false
  if (HAS_KANA.test(text) || HAS_HANGUL.test(text)) return true
  const han = (text.match(/[\u3400-\u9fff]/g) ?? []).length
  if (han > 0 && han >= visible.length * 0.5) return false
  return HAS_LATIN.test(text) || HAS_HAN.test(text)
}

const isJapanese = (text: string) => HAS_KANA.test(text)

/** 把译文按时间近似对齐到主歌词，返回「主歌词行号 -> 译文」 */
const alignToMain = (main: LrcLine[], sub: LrcLine[]) => {
  const map = new Map<number, string>()
  const used = new Set<number>()
  let candidates = 0
  for (const line of sub) {
    if (!line.text) continue
    candidates++
    let bestIndex = -1
    let bestDiff = Infinity
    for (let i = 0; i < main.length; i++) {
      if (used.has(i)) continue
      const diff = Math.abs(main[i].time - line.time)
      if (diff < bestDiff) {
        bestDiff = diff
        bestIndex = i
      }
    }
    if (bestIndex >= 0 && bestDiff <= ALIGN_TOLERANCE) {
      used.add(bestIndex)
      map.set(bestIndex, line.text)
    }
  }
  return { map, rate: candidates ? map.size / candidates : 0 }
}

/** 用主歌词的时间轴重建一份 LRC，保证后续按时间戳合并时能对上 */
const buildLrc = (main: LrcLine[], map: Map<number, string>) => {
  const out: string[] = []
  for (let i = 0; i < main.length; i++) {
    const text = map.get(i)
    if (text) out.push(`${main[i].prefix}${text}`)
  }
  return out.join('\n')
}

const withTimeout = async<T>(promise: Promise<T>, timeout: number, message: string): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | null = null
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => { reject(new Error(message)) }, timeout)
  })
  try {
    return await Promise.race([promise, timeoutPromise])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** 从其它音源捞现成的翻译/罗马音 */
const fromCrossSource = async(musicInfo: LX.Music.MusicInfoOnline, main: LrcLine[], needT: boolean, needR: boolean) => {
  let list: LX.Music.MusicInfoOnline[]
  try {
    list = await withTimeout(getOtherSource(musicInfo), CROSS_SOURCE_TIMEOUT, 'find other source timeout')
  } catch (err: any) {
    log.warn('supplement: find other source failed', err?.message ?? err)
    return EMPTY_RESULT
  }

  for (const candidate of list.slice(0, 5)) {
    if (candidate.source == musicInfo.source) continue
    let info: LX.Music.LyricInfo
    try {
      info = await withTimeout(
        musicSdk[candidate.source].getLyric(toOldMusicInfo(candidate)).promise as Promise<LX.Music.LyricInfo>,
        CROSS_SOURCE_TIMEOUT,
        'get other source lyric timeout',
      )
    } catch {
      continue
    }
    if (!info) continue

    const result: LyricSupplementResult = { ...EMPTY_RESULT }
    if (needT && info.tlyric) {
      const aligned = alignToMain(main, parseLrc(info.tlyric))
      if (aligned.rate >= ALIGN_ACCEPT_RATE && aligned.map.size > 3) {
        result.tlyric = buildLrc(main, aligned.map)
        result.fromCrossSource = true
      }
    }
    if (needR && info.rlyric) {
      const aligned = alignToMain(main, parseLrc(info.rlyric))
      if (aligned.rate >= ALIGN_ACCEPT_RATE && aligned.map.size > 3) {
        result.rlyric = buildLrc(main, aligned.map)
        result.fromCrossSource = true
      }
    }
    if (result.tlyric || result.rlyric) {
      log.info(`supplement: lyric from ${candidate.source} ${musicInfo.name}`)
      return result
    }
  }
  return EMPTY_RESULT
}

interface ModelTarget {
  text: string
  /** 该原文在主歌词里出现的所有行号，副歌重复时一次翻译即可 */
  indexes: number[]
}

const collectTargets = (main: LrcLine[], needT: boolean, needR: boolean) => {
  const byText = new Map<string, ModelTarget>()
  for (let i = 0; i < main.length; i++) {
    const text = main[i].text
    if (!text) continue
    if (!(needT && shouldTranslate(text)) && !(needR && isJapanese(text))) continue
    const hit = byText.get(text)
    if (hit) hit.indexes.push(i)
    else byText.set(text, { text, indexes: [i] })
  }
  return [...byText.values()]
}

const SYSTEM_PROMPT = `你在为歌词做逐行中文翻译与日语罗马音，只输出结果。
1. 中文译文要口语化、贴原意、保留语气；不逐字直译，不加引号、不加注释、不补原文没有的内容。
2. 日语行另给平文式（Hepburn）罗马音，按词用空格分隔，汉字按歌词语境取读音。
3. 原文已是中文则译文留空；不是日语的行则罗马音留空；纯符号、纯语气词两者都留空。
4. 输入每项的 i 必须原样带回，不得增删、不得改序。
5. 只输出 JSON：{"l":[[i,"译文","罗马音"]]}，不要 markdown，不要其他字段。`

const stripCodeFence = (content: string) => {
  const trimmed = content.trim()
  const match = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/)
  return match ? match[1] : trimmed
}

interface ChunkResult {
  tMap: Map<number, string>
  rMap: Map<number, string>
}

/** 请求一片歌词。返回空 map 表示这片失败，不影响其它片 */
const requestChunk = async(
  items: ModelTarget[],
  needT: boolean,
  needR: boolean,
  apiKey: string,
): Promise<ChunkResult> => {
  const tMap = new Map<number, string>()
  const rMap = new Map<number, string>()
  if (!items.length) return { tMap, rMap }

  const chars = items.reduce((sum, item) => sum + item.text.length, 0)
  const payload = {
    l: items.map((item, i) => ({ i, t: item.text })),
    t: needT,
    r: needR,
  }
  const maxTokens = Math.min(4000, Math.max(600, Math.ceil(chars * 2.2) + 200))

  let content = ''
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => { controller.abort() }, MODEL_TIMEOUT)
    const res = await fetch(DEEPSEEK_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: DEEPSEEK_MODEL,
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: JSON.stringify(payload) },
        ],
        response_format: { type: 'json_object' },
        temperature: 0.2,
        max_tokens: maxTokens,
        // 歌词翻译不需要推理，关掉可以显著降低延迟与费用
        thinking: { type: 'disabled' },
        stream: false,
      }),
      signal: controller.signal,
    }).finally(() => { clearTimeout(timer) })

    if (!res.ok) {
      log.warn('supplement: model http', res.status, await res.text().catch(() => ''))
      return { tMap, rMap }
    }
    const data = await res.json() as {
      choices?: Array<{ message?: { content?: string } }>
    }
    content = data.choices?.[0]?.message?.content ?? ''
  } catch (err: any) {
    log.warn('supplement: model request failed', err?.message ?? err)
    return { tMap, rMap }
  }

  let parsed: { l?: unknown, lines?: Array<{ i?: number, zh?: string, ro?: string }> }
  try {
    parsed = JSON.parse(stripCodeFence(content))
  } catch {
    log.warn('supplement: model output is not json')
    return { tMap, rMap }
  }

  // 新格式是三元组，旧格式是对象数组，两种都吃，避免模型不听话时整片白跑
  let rows: unknown[]
  if (Array.isArray(parsed.l)) rows = parsed.l
  else if (Array.isArray(parsed.lines)) rows = parsed.lines.map(item => [item?.i, item?.zh, item?.ro])
  else return { tMap, rMap }

  for (const row of rows) {
    if (!Array.isArray(row)) continue
    const target = items[Number(row[0])]
    if (!target) continue
    const zh = typeof row[1] == 'string' ? row[1].trim() : ''
    const ro = typeof row[2] == 'string' ? row[2].trim() : ''
    if (!zh && !ro) continue
    for (const index of target.indexes) {
      if (needT && zh) tMap.set(index, zh)
      if (needR && ro) rMap.set(index, ro)
    }
  }
  return { tMap, rMap }
}

/** 调用 DeepSeek 批量生成译文与罗马音。长歌词切片串行请求，单片失败不拖累其它片 */
const fromModel = async(
  main: LrcLine[],
  needT: boolean,
  needR: boolean,
  apiKey: string,
): Promise<LyricSupplementResult> => {
  const targets = collectTargets(main, needT, needR)
  if (!targets.length) return EMPTY_RESULT

  const chunks: ModelTarget[][] = []
  let current: ModelTarget[] = []
  let chars = 0
  for (const item of targets) {
    if (
      current.length &&
      (current.length >= CHUNK_MAX_LINES || chars + item.text.length > CHUNK_MAX_CHARS)
    ) {
      chunks.push(current)
      current = []
      chars = 0
    }
    current.push(item)
    chars += item.text.length
  }
  if (current.length) chunks.push(current)

  const tMap = new Map<number, string>()
  const rMap = new Map<number, string>()
  for (let i = 0; i < chunks.length; i++) {
    if (chunks.length > 1) log.info(`supplement: model chunk ${i + 1}/${chunks.length}`)
    const part = await requestChunk(chunks[i], needT, needR, apiKey)
    part.tMap.forEach((value, key) => { tMap.set(key, value) })
    part.rMap.forEach((value, key) => { rMap.set(key, value) })
  }

  return {
    tlyric: buildLrc(main, tMap),
    rlyric: buildLrc(main, rMap),
    fromCrossSource: false,
    fromModel: Boolean(tMap.size || rMap.size),
  }
}

const mergeSupplement = (
  base: LyricSupplementResult,
  extra: LyricSupplementResult,
): LyricSupplementResult => ({
  tlyric: base.tlyric || extra.tlyric,
  rlyric: base.rlyric || extra.rlyric,
  fromCrossSource: base.fromCrossSource || extra.fromCrossSource,
  fromModel: base.fromModel || extra.fromModel,
})

/**
 * 补全缺失的翻译与罗马音。
 * 两档顺序：cross-first 先借现成的再用 AI 补缺；ai-first 先让模型翻，模型不可用或失败再换源。
 */
export const supplementLyric = async({
  musicInfo,
  lyric,
  tlyric,
  rlyric,
}: {
  musicInfo: LX.Music.MusicInfoOnline
  lyric: string
  tlyric: string
  rlyric: string
}): Promise<LyricSupplementResult> => {
  const setting = settingState.setting
  const needT = setting['download.isDownloadTLyric'] && !tlyric
  const needR = setting['download.isDownloadRLyric'] && setting['download.isSupplementRomaji'] && !rlyric
  if (!needT && !needR) return EMPTY_RESULT

  const main = parseLrc(lyric)
  if (!main.length) return EMPTY_RESULT

  const allowCross = setting['download.isSupplementLyric']
  const apiKey = (setting['translate.apiKey'] ?? '').trim()
  const allowAi = setting['download.isMachineTranslate'] && Boolean(apiKey)
  if (!allowCross && !allowAi) return EMPTY_RESULT

  let result: LyricSupplementResult = { ...EMPTY_RESULT }

  if (setting['download.lyricPriority'] == 'ai-first' && allowAi) {
    result = mergeSupplement(result, await fromModel(main, needT, needR, apiKey))
    const stillT = needT && !result.tlyric
    const stillR = needR && !result.rlyric
    if (allowCross && (stillT || stillR)) {
      result = mergeSupplement(result, await fromCrossSource(musicInfo, main, stillT, stillR))
    }
    return result
  }

  if (allowCross) {
    result = mergeSupplement(result, await fromCrossSource(musicInfo, main, needT, needR))
  }
  const stillT = needT && !result.tlyric
  const stillR = needR && !result.rlyric
  if (allowAi && (stillT || stillR)) {
    result = mergeSupplement(result, await fromModel(main, stillT, stillR, apiKey))
  }
  return result
}
