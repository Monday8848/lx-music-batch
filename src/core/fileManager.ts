import {
  downloadFile,
  externalStorageDirectoryPath,
  moveFile,
  readDir,
  stat,
  temporaryDirectoryPath,
  unlink,
} from '@/utils/fs'
import {
  readLyric,
  readMetadata,
  writeLyric,
  writeMetadata,
  writePic,
} from '@/utils/localMediaMetadata'
import { findMusic } from '@/utils/musicSdk'
import { getLyricInfo, getPicPath } from '@/core/music'
import { handleGetOnlineMusicUrl } from '@/core/music/utils'
import { AI_LYRIC_TAG, supplementLyric } from '@/core/lyricSupplement'
import { mergeLyric } from '@/core/download'
import { log } from '@/utils/log'
import settingState from '@/store/setting/state'

/**
 * 文件管理：扫描下载目录、给已有音频补歌词、换音质。
 * 只处理本地文件，不碰云端列表。
 */

const AUDIO_EXT = ['mp3', 'flac', 'ogg', 'wav', 'm4a', 'aac', 'opus']

const joinPath = (...parts: string[]) => parts
  .filter(Boolean)
  .map((part, index) => index ? part.replace(/^\/+/, '') : part.replace(/\/+$/, ''))
  .join('/')

export interface FsEntry {
  name: string
  path: string
  isDir: boolean
  size: number
  ext: string
}

export const getDownloadRoot = () => joinPath(externalStorageDirectoryPath, 'Download', 'LXMusic')

export const listDir = async(dirPath: string): Promise<FsEntry[]> => {
  const files = await readDir(dirPath)
  const out: FsEntry[] = []
  for (const file of files) {
    const isDir = Boolean(file.isDirectory)
    const ext = isDir ? '' : (file.name.slice(file.name.lastIndexOf('.') + 1) || '').toLowerCase()
    if (!isDir && !AUDIO_EXT.includes(ext) && ext != 'lrc') continue
    out.push({
      name: file.name,
      path: file.path,
      isDir,
      size: Number(file.size) || 0,
      ext,
    })
  }
  return out.sort((a, b) => {
    if (a.isDir != b.isDir) return a.isDir ? -1 : 1
    return a.name.localeCompare(b.name)
  })
}

const formatInterval = (seconds: number) => {
  if (!seconds || seconds < 0) return ''
  const min = Math.floor(seconds / 60)
  const sec = Math.round(seconds % 60)
  return `${min}:${String(sec).padStart(2, '0')}`
}

/** 按标签里的歌名、歌手、时长找音源。宁可不匹配，也不能换成另一首歌 */
const findMatch = async(filePath: string) => {
  const meta = await readMetadata(filePath)
  if (!meta?.name) return null
  let list: LX.Music.MusicInfoOnline[] = []
  try {
    list = await findMusic({
      name: meta.name,
      singer: meta.singer,
      albumName: meta.albumName,
      interval: formatInterval(meta.interval),
      source: 'local',
    }) as LX.Music.MusicInfoOnline[]
  } catch (err: any) {
    log.warn('fileManager: find music failed', err?.message ?? err)
    return null
  }
  const hit = list[0]
  if (!hit) return null
  return { meta, hit }
}

export interface FileOpResult {
  ok: boolean
  message: string
}

/** 给单个文件补歌词：匹配音源 -> 取歌词 -> 补全 -> 写进内嵌标签 */
export const fillLyricForFile = async(filePath: string): Promise<FileOpResult> => {
  try {
    const matched = await findMatch(filePath)
    if (!matched) return { ok: false, message: '没有匹配到音源' }
    const { hit } = matched
    const info = await getLyricInfo({ musicInfo: hit, isRefresh: false })
    const lyric = info?.lyric?.trim() ?? ''
    if (!lyric) return { ok: false, message: '音源没有歌词' }

    let tlyric = info.tlyric?.trim() ?? ''
    let rlyric = info.rlyric?.trim() ?? ''
    let fromModel = false
    try {
      const supplement = await supplementLyric({ musicInfo: hit, lyric, tlyric, rlyric })
      if (supplement.tlyric) tlyric = supplement.tlyric
      if (supplement.rlyric) rlyric = supplement.rlyric
      fromModel = supplement.fromModel
    } catch (err: any) {
      log.warn('fileManager: supplement failed', err?.message ?? err)
    }
    const setting = settingState.setting
    let merged = mergeLyric(
      lyric,
      tlyric,
      rlyric,
      setting['download.isDownloadTLyric'],
      setting['download.isDownloadRLyric'],
    )
    if (fromModel) merged = `${AI_LYRIC_TAG}\n${merged}`
    await writeLyric(filePath, merged)
    return { ok: true, message: '' }
  } catch (err: any) {
    return { ok: false, message: String(err?.message ?? err) }
  }
}

const extForQuality = (quality: string) => quality.startsWith('flac') ? 'flac' : 'mp3'

/**
 * 换音质：重新下载目标音质，写标签与歌词成功后才替换原文件。
 * 任何一步失败都保留原文件，临时文件清掉。
 */
export const changeQualityForFile = async(
  filePath: string,
  quality: LX.Quality,
): Promise<FileOpResult> => {
  const matched = await findMatch(filePath)
  if (!matched) return { ok: false, message: '没有匹配到音源' }
  const { meta, hit } = matched
  const tmp = joinPath(temporaryDirectoryPath, `fm_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.${extForQuality(quality)}`)
  try {
    const result = await handleGetOnlineMusicUrl({
      musicInfo: hit,
      quality,
      isRefresh: false,
      allowToggleSource: false,
      onToggleSource: () => {},
    })
    if (!result?.url) return { ok: false, message: '音源没有返回下载地址' }

    const job = downloadFile(result.url, tmp)
    if (!job || typeof job !== 'object' || !(job as any).promise) return { ok: false, message: '下载模块不可用' }
    await job.promise

    const size = await stat(tmp).then(res => res.size).catch(() => 0)
    if (!size) return { ok: false, message: '下载到的文件为空' }

    await writeMetadata(tmp, {
      name: meta.name,
      singer: meta.singer,
      albumName: meta.albumName,
    }, false)

    const oldLyric = await readLyric(filePath).catch(() => '')
    if (oldLyric) await writeLyric(tmp, oldLyric)

    try {
      const picUrl = await getPicPath({ musicInfo: hit, isRefresh: false })
      if (picUrl) {
        const picPath = joinPath(temporaryDirectoryPath, `fm_pic_${Date.now()}.jpg`)
        const picJob = downloadFile(picUrl, picPath)
        if (picJob && typeof picJob === 'object' && (picJob as any).promise) {
          await picJob.promise
          await writePic(tmp, picPath).catch((err: any) => {
            log.warn('fileManager: write pic failed', err?.message ?? err)
          })
          await unlink(picPath).catch(() => {})
        }
      }
    } catch (err: any) {
      log.warn('fileManager: pic failed', err?.message ?? err)
    }

    const ext = extForQuality(quality)
    const target = filePath.replace(/\.[^./\\]+$/, '') + `.${ext}`
    const backup = `${filePath}.bak`
    await moveFile(filePath, backup)
    try {
      await moveFile(tmp, target)
      await unlink(backup).catch(() => {})
    } catch (err) {
      await moveFile(backup, filePath).catch(() => {})
      throw err
    }
    return { ok: true, message: target }
  } catch (err: any) {
    await unlink(tmp).catch(() => {})
    return { ok: false, message: String(err?.message ?? err) }
  }
}
