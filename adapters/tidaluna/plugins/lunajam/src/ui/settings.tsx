import { redux } from '@luna/lib'
import { LunaSelectItem, LunaSelectSetting, LunaSettings, LunaSwitchSetting, LunaTextSetting } from '@luna/ui'
import { useEffect, useState, type FC } from 'react'
import type { AudioMode } from '@everything-jam/protocol'
import { defaultSettings, normalizeServerUrl, validateDiscordClientId, type LunaJamSettings } from '../session/settings'
import { storage } from '../tidal/storage'

export const LunaJamSettingsView: FC = () => {
  const [cfg, setCfg] = useState<LunaJamSettings>(() => storage.get())
  const [serverDraft, setServerDraft] = useState<string>(() => storage.get().serverUrl)
  const [clientDraft, setClientDraft] = useState<string>(() => storage.get().discordClientId)

  const activeDeviceId =
    (redux.store.getState() as { player?: { activeDeviceId?: string } }).player?.activeDeviceId || 'default'
  const currentTrimMs = cfg.deviceTrims[activeDeviceId] ?? cfg.manualTrimMs

  useEffect(() => {
    const onChange = (next: LunaJamSettings) => {
      setCfg(next)
      setServerDraft(next.serverUrl)
      setClientDraft(next.discordClientId)
    }
    storage.onChange(onChange)
    return () => storage.off(onChange)
  }, [])

  const commitServerUrl = () => {
    const clean = normalizeServerUrl(serverDraft)
    setServerDraft(clean)
    storage.set({ serverUrl: clean })
  }

  const commitDiscordClientId = () => {
    const clean = validateDiscordClientId(clientDraft)
    setClientDraft(clean)
    storage.set({ discordClientId: clean })
  }

  const handleEnterCommit = (ev: { key: string; currentTarget: { blur?: () => void } }, commit: () => void) => {
    if (ev.key !== 'Enter') return
    commit()
    ev.currentTarget.blur?.()
  }

  return (
    <LunaSettings>
      <LunaSwitchSetting
        title="Discord Rich Presence"
        desc="Show TIDAL playback and active Jam rooms on Discord"
        checked={cfg.discordRpcEnabled}
        onChange={(_: unknown, checked: boolean) => storage.set({ discordRpcEnabled: checked })}
      />
      <LunaSwitchSetting
        title="Listen Together button in Discord"
        desc="Add a Join button to your Discord activity"
        checked={cfg.discordListenTogether}
        disabled={!cfg.discordRpcEnabled}
        onChange={(_: unknown, checked: boolean) => storage.set({ discordListenTogether: checked })}
      />
      <LunaSwitchSetting
        title="Show paused tracks in Discord"
        desc="Keep Rich Presence visible while paused"
        checked={cfg.discordShowPaused}
        disabled={!cfg.discordRpcEnabled}
        onChange={(_: unknown, checked: boolean) => storage.set({ discordShowPaused: checked })}
      />
      <LunaSwitchSetting
        title="Allow guests to add tracks by default"
        desc="Guests can add music to the queue when you host"
        checked={cfg.defaultAllowGuestAdd}
        onChange={(_: unknown, checked: boolean) => storage.set({ defaultAllowGuestAdd: checked })}
      />
      <LunaSwitchSetting
        title="Allow guests to control playback by default"
        desc="Guests can skip, pause, seek, and reorder tracks when you host"
        checked={cfg.defaultAllowGuestControl}
        onChange={(_: unknown, checked: boolean) => storage.set({ defaultAllowGuestControl: checked })}
      />
      <LunaSelectSetting<AudioMode>
        title="Default join audio mode"
        desc="Play synced audio on this device or only control the host queue"
        value={cfg.defaultGuestAudioMode}
        onChange={(ev: { target: { value: unknown } }) =>
          storage.set({ defaultGuestAudioMode: ev.target.value as AudioMode })
        }
      >
        <LunaSelectItem value="synced">This device</LunaSelectItem>
        <LunaSelectItem value="speaker">Host speaker</LunaSelectItem>
      </LunaSelectSetting>
      <div className="lj-root lj-trim-setting">
        <div className="lj-trim-setting-head">
          <span>Audio delay ({activeDeviceId})</span>
          <strong>{currentTrimMs >= 0 ? `+${currentTrimMs}` : currentTrimMs} ms</strong>
        </div>
        <input
          type="range"
          min={-500}
          max={500}
          step={5}
          value={currentTrimMs}
          aria-label="Audio latency trim in milliseconds"
          onChange={(ev) => storage.setDeviceTrimMs(activeDeviceId, Number(ev.target.value))}
        />
      </div>
      <LunaTextSetting
        title="Relay server URL"
        desc={`Default: ${defaultSettings.serverUrl}`}
        value={serverDraft}
        onChange={(ev: { target: { value: string } }) => setServerDraft(ev.target.value)}
        onBlur={commitServerUrl}
        onKeyDown={(ev) => handleEnterCommit(ev, commitServerUrl)}
      />
      <LunaTextSetting
        title="Discord Application ID"
        desc={`Default TIDAL ID: ${defaultSettings.discordClientId}`}
        value={clientDraft}
        onChange={(ev: { target: { value: string } }) => setClientDraft(ev.target.value)}
        onBlur={commitDiscordClientId}
        onKeyDown={(ev) => handleEnterCommit(ev, commitDiscordClientId)}
      />
    </LunaSettings>
  )
}
