import { memo, useCallback, useEffect, useRef, useState } from 'react'
import { StyleSheet, TouchableOpacity, View } from 'react-native'

import CheckBoxItem from '../../components/CheckBoxItem'
import SubTitle from '../../components/SubTitle'
import Text from '@/components/common/Text'
import InputItem from '@/components/MetadataEditModal/InputItem'
import { useSettingValue } from '@/store/setting/hook'
import { flushSetting, updateSetting } from '@/core/common'
import { useI18n } from '@/lang'
import { useTheme } from '@/store/theme/hook'

const SubItem = ({ check, label, onChange, disabled, level = 1 }: {
  check: boolean
  label: string
  onChange: (check: boolean) => void
  disabled: boolean
  level?: number
}) => (
  <View style={{ paddingLeft: level * 20 }}>
    <CheckBoxItem check={check} label={label} onChange={onChange} disabled={disabled} />
  </View>
)

export default memo(() => {
  const t = useI18n()
  const theme = useTheme()
  const enabled = useSettingValue('download.isDownloadLyric')
  const tlyric = useSettingValue('download.isDownloadTLyric')
  const rlyric = useSettingValue('download.isDownloadRLyric')
  const supplement = useSettingValue('download.isSupplementLyric')
  const supplementRomaji = useSettingValue('download.isSupplementRomaji')
  const machineTranslate = useSettingValue('download.isMachineTranslate')
  const embed = useSettingValue('download.isEmbedLyric')
  const lyricOnly = useSettingValue('download.isLyricOnly')
  const priority = useSettingValue('download.lyricPriority')
  const savedKey = useSettingValue('translate.apiKey')
  const hasLyric = enabled || embed

  const [apiKey, setApiKey] = useState(savedKey)
  const apiKeyRef = useRef(apiKey)
  const savedKeyRef = useRef(savedKey)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    setApiKey(savedKey)
    apiKeyRef.current = savedKey
    savedKeyRef.current = savedKey
  }, [savedKey])

  // 防抖写盘之外，离开页面时再强制写一次：返回键退出不会触发失焦
  const persistKey = useCallback((raw?: string) => {
    if (timerRef.current) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
    const value = (raw ?? apiKeyRef.current).trim()
    if (value == savedKeyRef.current) return
    updateSetting({ 'translate.apiKey': value })
    flushSetting()
    savedKeyRef.current = value
  }, [])

  const handleKeyChange = useCallback((value: string) => {
    setApiKey(value)
    apiKeyRef.current = value
    if (timerRef.current) clearTimeout(timerRef.current)
    timerRef.current = setTimeout(() => { persistKey(value) }, 800)
  }, [persistKey])

  useEffect(() => () => {
    persistKey()
  }, [persistKey])

  return (
    <SubTitle title={t('setting_download_lyric_group')}>
      <CheckBoxItem
        check={lyricOnly}
        label={t('setting_download_lyric_only')}
        onChange={check => { updateSetting({ 'download.isLyricOnly': check }) }}
      />
      <Text size={12} color={theme['c-font-label']} style={styles.subTip}>{t('setting_download_lyric_only_tip')}</Text>
      <CheckBoxItem
        check={enabled}
        label={t('setting_download_lyric')}
        onChange={check => { updateSetting({ 'download.isDownloadLyric': check }) }}
      />
      <CheckBoxItem
        check={embed}
        label={t('setting_download_embed_lyric')}
        onChange={check => { updateSetting({ 'download.isEmbedLyric': check }) }}
      />
      <SubItem
        check={tlyric}
        disabled={!hasLyric}
        label={t('setting_download_tlyric')}
        onChange={check => { updateSetting({ 'download.isDownloadTLyric': check }) }}
      />
      <SubItem
        level={2}
        check={supplement}
        disabled={!hasLyric || !tlyric}
        label={t('setting_download_supplement_lyric')}
        onChange={check => { updateSetting({ 'download.isSupplementLyric': check }) }}
      />
      <SubItem
        check={rlyric}
        disabled={!hasLyric}
        label={t('setting_download_rlyric')}
        onChange={check => { updateSetting({ 'download.isDownloadRLyric': check }) }}
      />
      <SubItem
        level={2}
        check={supplementRomaji}
        disabled={!hasLyric || !rlyric || !supplement}
        label={t('setting_download_supplement_romaji')}
        onChange={check => { updateSetting({ 'download.isSupplementRomaji': check }) }}
      />
      <SubItem
        level={2}
        check={machineTranslate}
        disabled={!hasLyric || !tlyric || !supplement}
        label={t('setting_download_machine_translate')}
        onChange={check => { updateSetting({ 'download.isMachineTranslate': check }) }}
      />
      {hasLyric && tlyric && supplement && machineTranslate
        ? (
            <View style={styles.priorityBox}>
              <Text size={13} color={theme['c-font-label']} style={styles.priorityTitle}>{t('setting_download_lyric_priority')}</Text>
              <CheckBoxItem
                check={priority == 'cross-first'}
                label={t('setting_download_priority_cross')}
                onChange={() => { updateSetting({ 'download.lyricPriority': 'cross-first' }) }}
              />
              <CheckBoxItem
                check={priority == 'ai-first'}
                label={t('setting_download_priority_ai')}
                onChange={() => { updateSetting({ 'download.lyricPriority': 'ai-first' }) }}
              />
            </View>
          )
        : null}
      {hasLyric && tlyric && supplement && machineTranslate
        ? (
            <View style={styles.keyBox}>
              <InputItem
                label={t('setting_translate_api_key')}
                value={apiKey}
                onChanged={handleKeyChange}
                onEndEditing={() => { persistKey() }}
                onBlur={() => { persistKey() }}
                placeholder="sk-..."
                secureTextEntry
              />
              <View style={styles.keyRow}>
                <Text size={12} color={theme['c-font-label']}>
                  {savedKey ? t('setting_translate_api_key_saved') : t('setting_translate_api_key_empty')}
                </Text>
                <TouchableOpacity onPress={() => { persistKey() }} style={styles.saveBtn} activeOpacity={0.7}>
                  <Text size={12} color={theme['c-primary-background']}>{t('setting_translate_api_key_save')}</Text>
                </TouchableOpacity>
              </View>
              <Text size={12} color={theme['c-font-label']} style={styles.keyTip}>{t('setting_download_machine_translate_tip')}</Text>
            </View>
          )
        : null}
      <Text size={12} color={theme['c-font-label']} style={styles.tip}>{t('setting_download_lyric_tip')}</Text>
    </SubTitle>
  )
})

const styles = StyleSheet.create({
  priorityBox: {
    paddingLeft: 40,
    paddingRight: 15,
    paddingTop: 6,
  },
  priorityTitle: {
    paddingLeft: 25,
    paddingBottom: 2,
  },
  keyBox: {
    paddingLeft: 40,
    paddingRight: 15,
    paddingTop: 8,
  },
  keyRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: -6,
    marginBottom: 8,
    paddingLeft: 25,
    paddingRight: 6,
  },
  saveBtn: {
    paddingVertical: 4,
    paddingHorizontal: 10,
    borderRadius: 4,
    backgroundColor: 'rgba(255, 255, 255, 0.12)',
  },
  subTip: {
    paddingLeft: 25,
    paddingRight: 15,
    marginTop: -4,
    marginBottom: 4,
  },
  keyTip: {
    marginTop: -6,
    marginBottom: 8,
  },
  tip: {
    marginTop: 6,
    paddingLeft: 25,
    paddingRight: 15,
  },
})
