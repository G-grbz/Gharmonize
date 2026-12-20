import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { RULED_SETTING_KEYS, areWebBinariesEnabled, describeRuledSetting, normalizeRuledSetting } from '../modules/settingRules.js'
import { initializeRuntimeEnvironment } from '../modules/runtimeEnvironment.js'

test('automatic tool updates keep their defaults inside and outside Docker', () => {
  assert.equal(areWebBinariesEnabled({}), true)
  assert.equal(areWebBinariesEnabled({ GHARMONIZE_WEB_BINARIES: '0', GHARMONIZE_WEB_BINARIES_IN_DOCKER: '1' }), false)
  assert.equal(areWebBinariesEnabled({}, { inDocker: true }), false)
  assert.equal(areWebBinariesEnabled({ GHARMONIZE_WEB_BINARIES_IN_DOCKER: '1' }, { inDocker: true }), true)
  assert.equal(areWebBinariesEnabled({ GHARMONIZE_WEB_BINARIES: '1' }, { inDocker: true }), true)
})

test('stored values are shown as what they do', () => {
  assert.equal(describeRuledSetting('GHARMONIZE_UPDATE_CHECK', undefined), '1')
  assert.equal(describeRuledSetting('RETAG_ONLINE_METADATA', '0'), '0')
  assert.equal(describeRuledSetting('YTDLP_AUDIO_LIMIT_RATE', '999999500K'), '')
  assert.equal(describeRuledSetting('YTDLP_AUDIO_LIMIT_RATE', '2M'), '2M')
})

test('values from Settings are checked', () => {
  assert.equal(normalizeRuledSetting('YTDLP_AUDIO_LIMIT_RATE', ' 1.5m '), '1.5M')
  assert.equal(normalizeRuledSetting('YTDLP_AUDIO_LIMIT_RATE', ''), '')
  for (const bad of ['0', 'fast', '--exec', '2M --exec x', '-5']) assert.throws(() => normalizeRuledSetting('YTDLP_AUDIO_LIMIT_RATE', bad), bad)
  assert.equal(normalizeRuledSetting('YTDLP_FRAGMENT_CONCURRENCY', '08'), '8')
  for (const bad of ['0', '17', '2.5', 'x']) assert.throws(() => normalizeRuledSetting('YTDLP_FRAGMENT_CONCURRENCY', bad), bad)
  const name = '%(artist|album_artist)s - %(track|title)s'
  assert.equal(normalizeRuledSetting('FILENAME_TEMPLATE', name), name)
  for (const bad of ['%(artist)s', 'song', '../%(title)s', '%(title)s\nX=1', '%(title)d %(title)s', `%(title)s${'a'.repeat(200)}`]) assert.throws(() => normalizeRuledSetting('FILENAME_TEMPLATE', bad), bad)
  assert.equal(normalizeRuledSetting('APPLE_TAG_FALLBACK', 'on'), '1')
  assert.equal(normalizeRuledSetting('APPLE_TAG_FALLBACK', ''), '0')
})

test('every setting can be saved, shown and translated', () => {
  const api = fs.readFileSync('modules/settings.js', 'utf8')
  const ui = fs.readFileSync('public/ui/SettingsManager.js', 'utf8')
  for (const key of RULED_SETTING_KEYS) {
    assert.ok(api.includes(`case '${key}': process.env.${key} = value`), key)
    if (key === 'GHARMONIZE_WEB_BINARIES_IN_DOCKER') continue
    assert.ok(ui.includes(`id="f_${key}"`), key)
    const hint = ui.match(new RegExp(`for="f_${key}"[^\\n]*\\n\\s*<div[^>]*data-i18n="([^"]+)"`))[1]
    for (const lang of ['tr', 'en', 'de', 'fr', 'es']) {
      const messages = JSON.parse(fs.readFileSync(`public/lang/${lang}.json`, 'utf8'))
      assert.ok(messages[`settings.field.${key}`] && messages[hint], `${lang} ${key}`)
    }
  }
})

test('values passed by the deployment are told apart from the env files', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-rules-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.writeFileSync(`${root}/.env`, 'FILENAME_TEMPLATE=%(title)s\n')
  const { deploymentKeys } = initializeRuntimeEnvironment({ env: { DATA_DIR: root, GHARMONIZE_WEB_BINARIES_IN_DOCKER: '1' }, cwd: root })
  assert.ok(deploymentKeys.includes('GHARMONIZE_WEB_BINARIES_IN_DOCKER'))
  assert.equal(deploymentKeys.includes('FILENAME_TEMPLATE'), false)
})
