import { memo, useEffect, useState } from 'react'
import { StyleSheet, View } from 'react-native'

import CheckBoxItem from '../../components/CheckBoxItem'
import SubTitle from '../../components/SubTitle'
import Text from '@/components/common/Text'
import InputItem from '@/components/MetadataEditModal/InputItem'
import { useSettingValue } from '@/store/setting/hook'
import { updateSetting } from '@/core/common'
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
  const savedKey = useSettingValue('translate.apiKey')

  const [apiKey, setApiKey] = useState(savedKey)
  useEffect(() => { setApiKey(savedKey) }, [savedKey])

  const saveApiKey = () => {
    const value = apiKey.trim()
    if (value == savedKey) return
    updateSetting({ 'translate.apiKey': value })
  }

  return (
    <SubTitle title={t('setting_download_lyric_group')}>
      <CheckBoxItem
        check={enabled}
        label={t('setting_download_lyric')}
        onChange={check => { updateSetting({ 'download.isDownloadLyric': check }) }}
      />
      <SubItem
        check={tlyric}
        disabled={!enabled}
        label={t('setting_download_tlyric')}
        onChange={check => { updateSetting({ 'download.isDownloadTLyric': check }) }}
      />
      <SubItem
        level={2}
        check={supplement}
        disabled={!enabled || !tlyric}
        label={t('setting_download_supplement_lyric')}
        onChange={check => { updateSetting({ 'download.isSupplementLyric': check }) }}
      />
      <SubItem
        check={rlyric}
        disabled={!enabled}
        label={t('setting_download_rlyric')}
        onChange={check => { updateSetting({ 'download.isDownloadRLyric': check }) }}
      />
      <SubItem
        level={2}
        check={supplementRomaji}
        disabled={!enabled || !rlyric || !supplement}
        label={t('setting_download_supplement_romaji')}
        onChange={check => { updateSetting({ 'download.isSupplementRomaji': check }) }}
      />
      <SubItem
        level={2}
        check={machineTranslate}
        disabled={!enabled || !tlyric || !supplement}
        label={t('setting_download_machine_translate')}
        onChange={check => { updateSetting({ 'download.isMachineTranslate': check }) }}
      />
      {enabled && tlyric && supplement && machineTranslate
        ? (
            <View style={styles.keyBox}>
              <InputItem
                label={t('setting_translate_api_key')}
                value={apiKey}
                onChanged={setApiKey}
                onEndEditing={saveApiKey}
                onBlur={saveApiKey}
                placeholder="sk-..."
                secureTextEntry
              />
              <Text size={12} color={theme['c-font-label']} style={styles.keyTip}>{t('setting_download_machine_translate_tip')}</Text>
            </View>
          )
        : null}
      <SubItem
        check={embed}
        disabled={!enabled}
        label={t('setting_download_embed_lyric')}
        onChange={check => { updateSetting({ 'download.isEmbedLyric': check }) }}
      />
      <Text size={12} color={theme['c-font-label']} style={styles.tip}>{t('setting_download_lyric_tip')}</Text>
    </SubTitle>
  )
})

const styles = StyleSheet.create({
  keyBox: {
    paddingLeft: 40,
    paddingRight: 15,
    paddingTop: 8,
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
