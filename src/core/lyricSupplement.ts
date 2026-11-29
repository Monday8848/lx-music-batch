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
const MAX_MODEL_LINES = 160
const MAX_MODEL_CHARS = 6000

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

interface ModelLine {
  i: number
  zh?: string
  ro?: string
}

const SYSTEM_PROMPT = `你是歌词排版助手，负责给一首歌的歌词逐行补全中文翻译和日语罗马音。
规则：
1. 把每行翻译成自然、口语化的简体中文，保留原意与语气，不要解释、不要加注释、不要加引号。
2. 如果该行是日语，给出整行罗马音：平文式（Hepburn）拼写，按词用空格分隔，汉字按歌词语境取读音。
3. 已经是中文的行，zh 留空字符串。
4. 不是日语的行，ro 留空字符串。
5. 纯音乐、无意义的行，zh 和 ro 都留空字符串。
6. 必须覆盖输入里的每一行，i 原样返回，不要新增或遗漏。
输出必须是 JSON 对象，格式为 {"lines":[{"i":0,"zh":"...","ro":"..."}]}。只输出 JSON。`

const stripCodeFence = (content: string) => {
  const trimmed = content.trim()
  const match = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/)
  return match ? match[1] : trimmed
}

/** 调用 DeepSeek 批量生成译文与罗马音 */
const fromModel = async(
  main: LrcLine[],
  needT: boolean,
  needR: boolean,
  apiKey: string,
): Promise<LyricSupplementResult> => {
  const indexes: number[] = []
  let chars = 0
  for (let i = 0; i < main.length; i++) {
    const text = main[i].text
    if (!text) continue
    const wantsRomaji = needR && isJapanese(text)
    const wantsTranslation = needT && shouldTranslate(text)
    if (!wantsRomaji && !wantsTranslation) continue
    if (indexes.length >= MAX_MODEL_LINES) break
    if (chars + text.length > MAX_MODEL_CHARS) break
    chars += text.length
    indexes.push(i)
  }
  if (!indexes.length) return EMPTY_RESULT

  const payload = {
    lines: indexes.map((i) => ({ i, text: main[i].text })),
    needTranslation: needT,
    needRomaji: needR,
  }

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
        temperature: 0.3,
        max_tokens: 4000,
        // 歌词翻译不需要推理，关掉可以显著降低延迟与费用
        thinking: { type: 'disabled' },
        stream: false,
      }),
      signal: controller.signal,
    }).finally(() => { clearTimeout(timer) })

    if (!res.ok) {
      log.warn('supplement: model http', res.status, await res.text().catch(() => ''))
      return EMPTY_RESULT
    }
    const data = await res.json() as {
      choices?: Array<{ message?: { content?: string } }>
    }
    content = data.choices?.[0]?.message?.content ?? ''
  } catch (err: any) {
    log.warn('supplement: model request failed', err?.message ?? err)
    return EMPTY_RESULT
  }

  let parsed: { lines?: ModelLine[] }
  try {
    parsed = JSON.parse(stripCodeFence(content))
  } catch {
    log.warn('supplement: model output is not json')
    return EMPTY_RESULT
  }
  if (!Array.isArray(parsed.lines)) return EMPTY_RESULT

  const tMap = new Map<number, string>()
  const rMap = new Map<number, string>()
  for (const item of parsed.lines) {
    const i = Number(item?.i)
    if (!Number.isInteger(i) || i < 0 || i >= main.length) continue
    if (needT && typeof item.zh == 'string' && item.zh.trim()) tMap.set(i, item.zh.trim())
    if (needR && typeof item.ro == 'string' && item.ro.trim()) rMap.set(i, item.ro.trim())
  }

  return {
    tlyric: buildLrc(main, tMap),
    rlyric: buildLrc(main, rMap),
    fromCrossSource: false,
    fromModel: Boolean(tMap.size || rMap.size),
  }
}

/**
 * 补全缺失的翻译与罗马音。
 * 顺序：其它音源的现成歌词 -> DeepSeek 生成（需开关与 Key）。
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

  let result: LyricSupplementResult = { ...EMPTY_RESULT }
  if (setting['download.isSupplementLyric']) {
    result = await fromCrossSource(musicInfo, main, needT, needR)
  }

  const stillNeedT = needT && !result.tlyric
  const stillNeedR = needR && !result.rlyric
  const apiKey = (setting['translate.apiKey'] ?? '').trim()
  if (
    (stillNeedT || stillNeedR) &&
    apiKey &&
    setting['download.isSupplementLyric'] &&
    setting['download.isMachineTranslate']
  ) {
    const generated = await fromModel(main, stillNeedT, stillNeedR, apiKey)
    result = {
      tlyric: result.tlyric || generated.tlyric,
      rlyric: result.rlyric || generated.rlyric,
      fromCrossSource: result.fromCrossSource,
      fromModel: generated.fromModel,
    }
  }

  return result
}
