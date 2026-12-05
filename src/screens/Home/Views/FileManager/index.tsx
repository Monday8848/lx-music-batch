import { memo, useCallback, useEffect, useRef, useState } from 'react'
import { FlatList, Modal, TouchableOpacity, View } from 'react-native'

import Text from '@/components/common/Text'
import { Icon } from '@/components/common/Icon'
import { useTheme } from '@/store/theme/hook'
import { useI18n } from '@/lang'
import { createStyle, toast } from '@/utils/tools'
import { BorderWidths, BorderRadius } from '@/theme'
import MetadataEditModal, { type MetadataEditType } from '@/components/MetadataEditModal'
import {
  changeQualityForFile,
  fillLyricForFile,
  getDownloadRoot,
  listDir,
  type FsEntry,
} from '@/core/fileManager'

const formatSize = (bytes: number) => {
  if (!bytes || bytes < 0) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

const QUALITY_OPTIONS: Array<{ value: LX.Quality, label: string }> = [
  { value: 'flac24bit', label: 'FLAC 24bit' },
  { value: 'flac', label: 'FLAC' },
  { value: '320k', label: '320k MP3' },
  { value: '128k', label: '128k MP3' },
]

export default memo(() => {
  const t = useI18n()
  const theme = useTheme()
  const metadataRef = useRef<MetadataEditType>(null)
  const [dir, setDir] = useState(getDownloadRoot())
  const [entries, setEntries] = useState<FsEntry[]>([])
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [selectMode, setSelectMode] = useState(false)
  const [busy, setBusy] = useState('')
  const [qualityOpen, setQualityOpen] = useState(false)

  const load = useCallback(async(target: string) => {
    try {
      const list = await listDir(target)
      setEntries(list)
      setDir(target)
    } catch {
      // 目录还没建（从没下载过）或没权限时按空目录处理，不弹错误打断浏览
      setEntries([])
      setDir(target)
    }
  }, [])

  useEffect(() => { void load(getDownloadRoot()) }, [load])

  const toggleSelect = useCallback((path: string) => {
    setSelected(prev => {
      const next = new Set(prev)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }, [])

  const exitSelect = useCallback(() => {
    setSelectMode(false)
    setSelected(new Set())
  }, [])

  const selectedFiles = entries.filter(entry => !entry.isDir && selected.has(entry.path))

  const runBatch = useCallback(async(kind: 'lyric' | 'quality', quality?: LX.Quality) => {
    if (busy) return
    const files = selectedFiles
    if (!files.length) {
      toast(t('file_manager_no_selection'))
      return
    }
    let ok = 0
    let fail = 0
    for (let i = 0; i < files.length; i++) {
      setBusy(`${i + 1}/${files.length}`)
      const result = kind == 'lyric'
        ? await fillLyricForFile(files[i].path)
        : await changeQualityForFile(files[i].path, quality!)
      if (result.ok) ok++
      else fail++
    }
    setBusy('')
    toast(t('file_manager_batch_done', { ok, fail }), 'long')
    exitSelect()
    void load(dir)
  }, [busy, dir, exitSelect, load, selectedFiles, t])

  const goUp = useCallback(() => {
    const root = getDownloadRoot()
    if (dir == root) return
    const parent = dir.slice(0, dir.lastIndexOf('/'))
    void load(parent.length >= root.length ? parent : root)
  }, [dir, load])

  const renderItem = useCallback(({ item }: { item: FsEntry }) => {
    const checked = selected.has(item.path)
    const icon = item.isDir ? 'add_folder' : item.ext == 'lrc' ? 'lyric-on' : 'music_time'
    return (
      <TouchableOpacity
        activeOpacity={0.7}
        style={{ ...styles.item, borderBottomColor: theme['c-border-background'] }}
        onPress={() => {
          if (selectMode) {
            toggleSelect(item.path)
            return
          }
          if (item.isDir) {
            void load(item.path)
            return
          }
          if (item.ext == 'lrc') {
            toast(t('file_manager_lrc_tip'))
            return
          }
          metadataRef.current?.show(item.path)
        }}
        onLongPress={() => {
          if (item.isDir) return
          if (!selectMode) setSelectMode(true)
          toggleSelect(item.path)
        }}
      >
        <Icon name={icon} size={20} color={item.isDir ? theme['c-primary'] : theme['c-font-label']} />
        <View style={styles.itemText}>
          <Text size={14} numberOfLines={1}>{item.name}</Text>
          <Text size={11} color={theme['c-font-label']} numberOfLines={1}>
            {item.isDir ? t('file_manager_folder') : `${(item.ext || '').toUpperCase()}${item.size ? ` · ${formatSize(item.size)}` : ''}`}
          </Text>
        </View>
        {selectMode && !item.isDir
          ? <Icon name={checked ? 'checkbox-marked' : 'checkbox-blank-outline'} size={20} color={checked ? theme['c-primary'] : theme['c-font-label']} />
          : item.isDir ? <Icon name="chevron-right" size={16} color={theme['c-font-label']} /> : null}
      </TouchableOpacity>
    )
  }, [load, selectMode, selected, t, theme, toggleSelect])

  return (
    <View style={styles.container}>
      <View style={{ ...styles.header, borderBottomColor: theme['c-border-background'] }}>
        <View style={styles.headerRow}>
          <TouchableOpacity
            onPress={goUp}
            disabled={dir == getDownloadRoot()}
            style={styles.iconBtn}
          >
            <Icon name="back-2" size={18} color={dir == getDownloadRoot() ? theme['c-350'] : theme['c-primary']} />
          </TouchableOpacity>
          <Text size={14} numberOfLines={1} style={styles.path}>{dir.replace(getDownloadRoot(), t('file_manager_root'))}</Text>
          <TouchableOpacity
            onPress={() => {
              if (selectMode) exitSelect()
              else setSelectMode(true)
            }}
            style={styles.iconBtn}
          >
            <Icon name={selectMode ? 'close' : 'checkbox-blank-outline'} size={18} color={theme['c-primary']} />
          </TouchableOpacity>
        </View>
        {busy
          ? <Text size={11} color={theme['c-primary']} style={styles.busy}>{t('file_manager_working', { progress: busy })}</Text>
          : null}
      </View>

      <FlatList
        data={entries}
        keyExtractor={item => item.path}
        renderItem={renderItem}
        style={styles.list}
        contentContainerStyle={styles.listContent}
        ListEmptyComponent={
          <View style={styles.empty}>
            <Icon name="add_folder" size={38} color={theme['c-350']} />
            <Text size={13} color={theme['c-font-label']} style={styles.emptyText}>{t('file_manager_empty')}</Text>
          </View>
        }
      />

      {selectMode
        ? <View style={{ ...styles.bar, backgroundColor: theme['c-content-background'], borderTopColor: theme['c-border-background'] }}>
            <TouchableOpacity
              style={styles.barBtn}
              onPress={() => {
                const files = entries.filter(entry => !entry.isDir)
                setSelected(prev => prev.size == files.length ? new Set() : new Set(files.map(entry => entry.path)))
              }}
            >
              <Text size={12} color={theme['c-primary']}>{t('file_manager_select_all')}</Text>
            </TouchableOpacity>
            <TouchableOpacity style={styles.barBtn} disabled={Boolean(busy)} onPress={() => { void runBatch('lyric') }}>
              <Text size={12} color={theme['c-primary']}>{t('file_manager_fill_lyric')}</Text>
            </TouchableOpacity>
            <TouchableOpacity style={styles.barBtn} disabled={Boolean(busy)} onPress={() => { setQualityOpen(true) }}>
              <Text size={12} color={theme['c-primary']}>{t('file_manager_change_quality')}</Text>
            </TouchableOpacity>
            <TouchableOpacity style={styles.barBtn} onPress={exitSelect}>
              <Text size={12} color={theme['c-font-label']}>{t('file_manager_cancel')}</Text>
            </TouchableOpacity>
          </View>
        : null}

      <Modal
        transparent
        visible={qualityOpen}
        animationType="fade"
        onRequestClose={() => { setQualityOpen(false) }}
      >
        <TouchableOpacity activeOpacity={1} style={styles.mask} onPress={() => { setQualityOpen(false) }}>
          <View style={{ ...styles.modalBox, backgroundColor: theme['c-content-background'] }}>
            <Text size={15} style={styles.modalTitle}>{t('file_manager_quality_title')}</Text>
            {QUALITY_OPTIONS.map(option => (
              <TouchableOpacity
                key={option.value}
                style={{ ...styles.modalItem, borderTopColor: theme['c-border-background'] }}
                onPress={() => {
                  setQualityOpen(false)
                  void runBatch('quality', option.value)
                }}
              >
                <Text size={14}>{option.label}</Text>
              </TouchableOpacity>
            ))}
          </View>
        </TouchableOpacity>
      </Modal>

      <MetadataEditModal ref={metadataRef} onUpdate={() => { void load(dir) }} />
    </View>
  )
})

const styles = createStyle({
  container: {
    flex: 1,
  },
  header: {
    paddingLeft: 8,
    paddingRight: 8,
    paddingTop: 8,
    paddingBottom: 6,
    borderBottomWidth: BorderWidths.normal,
    flexGrow: 0,
    flexShrink: 0,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  iconBtn: {
    padding: 8,
  },
  path: {
    flex: 1,
    paddingLeft: 4,
    paddingRight: 4,
  },
  busy: {
    paddingLeft: 12,
    paddingBottom: 4,
  },
  list: {
    flex: 1,
  },
  listContent: {
    paddingBottom: 90,
  },
  item: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingLeft: 15,
    paddingRight: 15,
    paddingTop: 12,
    paddingBottom: 12,
    borderBottomWidth: BorderWidths.normal,
  },
  itemText: {
    flex: 1,
    paddingLeft: 12,
    paddingRight: 8,
  },
  bar: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-around',
    paddingTop: 10,
    paddingBottom: 12,
    borderTopWidth: BorderWidths.normal,
  },
  barBtn: {
    paddingLeft: 10,
    paddingRight: 10,
    paddingTop: 4,
    paddingBottom: 4,
  },
  mask: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.5)',
    justifyContent: 'center',
    paddingLeft: 40,
    paddingRight: 40,
  },
  modalBox: {
    borderRadius: BorderRadius.normal,
    paddingTop: 14,
    paddingBottom: 6,
    overflow: 'hidden',
  },
  modalTitle: {
    paddingLeft: 16,
    paddingBottom: 10,
  },
  modalItem: {
    paddingLeft: 16,
    paddingRight: 16,
    paddingTop: 13,
    paddingBottom: 13,
    borderTopWidth: BorderWidths.normal,
  },
  empty: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingTop: 120,
  },
  emptyText: {
    marginTop: 12,
  },
})
