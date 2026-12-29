import { useEffect, useState, type FormEvent } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { api, apiError } from '../shared/api'
import { formatMoney } from '../shared/lib'
import { MetaAdsIcon, GoogleAdsIcon, SearchConsoleIcon } from '../components/ExtensionIcons'
import { Icon, LoadingState, useDocumentTitle, useToast } from '../components/UI'
import './ExtensionsPage.css'

type ExtKey = 'meta-ads' | 'google-ads' | 'search-console'

interface ExtView {
  key: ExtKey
  name: string
  description: string
  configured: boolean
  status: 'CONNECTED' | 'ERROR' | 'NOT_CONFIGURED'
  fields: Record<string, string>
  secretStatus: Record<string, { set: boolean; masked: string | null }>
  accountName: string | null
  currency: string | null
  lastTestedAt: string | null
  lastError: string | null
  updatedAt?: string | null
}

interface ExtMetrics {
  success: boolean
  connected: boolean
  days: number
  summary: Record<string, number> | null
  rows: Array<Record<string, any>>
}

const META: Record<
  ExtKey,
  {
    label: string
    icon: (size?: number) => React.ReactNode
    fields: Array<{ key: string; label: string; placeholder: string; help: string }>
    secrets: Array<{ key: string; label: string; placeholder: string; help: string }>
    guide: string[]
  }
> = {
  'meta-ads': {
    label: 'Meta Ads',
    icon: (size = 20) => <MetaAdsIcon size={size} />,
    fields: [
      { key: 'adAccountId', label: 'Ad Account ID', placeholder: 'act_1234567890', help: 'Found in Meta Ads Manager URL or Business Settings → Ad Accounts.' },
      { key: 'pixelId', label: 'Pixel / Dataset ID (optional)', placeholder: '123456789012345', help: 'Used for purchase event verification.' },
    ],
    secrets: [
      { key: 'accessToken', label: 'System User Access Token', placeholder: 'EAAG…', help: 'Requires ads_read permission on the selected ad account.' },
    ],
    guide: [
      'Open Meta Business Suite → System Users and generate a permanent token with ads_read permission.',
      'Assign the Youthnic Ad Account to that System User.',
      'Paste the Ad Account ID and Token below, click Save, then Test connection.',
    ],
  },
  'google-ads': {
    label: 'Google Ads',
    icon: (size = 20) => <GoogleAdsIcon size={size} />,
    fields: [
      { key: 'customerId', label: 'Customer ID', placeholder: '123-456-7890', help: '10-digit account ID shown top-right in Google Ads.' },
      { key: 'loginCustomerId', label: 'Manager Account ID (MCC, optional)', placeholder: '987-654-3210', help: 'Required only if accessing via an MCC manager account.' },
      { key: 'clientId', label: 'OAuth Client ID', placeholder: 'xxxx.apps.googleusercontent.com', help: 'From Google Cloud Console with Google Ads API enabled.' },
    ],
    secrets: [
      { key: 'developerToken', label: 'Developer Token', placeholder: 'ABcd…', help: 'Found in Google Ads → Tools → API Center.' },
      { key: 'clientSecret', label: 'OAuth Client Secret', placeholder: 'GOCSPX-…', help: 'Matching secret for the OAuth Client ID.' },
      { key: 'refreshToken', label: 'OAuth Refresh Token', placeholder: '1//0g…', help: 'Offline refresh token granted with adwords scope.' },
    ],
    guide: [
      'Enable Google Ads API in Google Cloud Console and grab your Developer Token from API Center.',
      `In Google Cloud Console enable the Google Ads + Search Console APIs, publish the OAuth consent screen (in Testing the connection expires after 7 days) and add this redirect URI to the OAuth client: ${window.location.origin}/api/extensions/google/oauth/callback`,
      'Save Client ID + Client Secret below, click Connect with Google and sign in (fills the refresh token for both Google extensions), add the Developer Token, then Test connection. A test-level Developer Token only works on test accounts - apply for Basic access for the live account.',
    ],
  },
  'search-console': {
    label: 'Search Console',
    icon: (size = 20) => <SearchConsoleIcon size={size} />,
    fields: [
      { key: 'siteUrl', label: 'Property URL', placeholder: 'https://youthnic.com/ or sc-domain:youthnic.com', help: 'Exact property string registered in Google Search Console.' },
      { key: 'clientId', label: 'OAuth Client ID', placeholder: 'xxxx.apps.googleusercontent.com', help: 'Google Cloud OAuth client with Search Console API enabled.' },
    ],
    secrets: [
      { key: 'clientSecret', label: 'OAuth Client Secret', placeholder: 'GOCSPX-…', help: 'Matching secret for the OAuth Client ID.' },
      { key: 'refreshToken', label: 'OAuth Refresh Token', placeholder: '1//0g…', help: 'Offline refresh token with webmasters.readonly scope.' },
    ],
    guide: [
      'Enable Google Search Console API in Google Cloud Console.',
      'Ensure the Google account you connect has at least Restricted viewer access to the youthnic.com property.',
      'Save the exact Property URL plus Client ID/Secret, click Connect with Google (same grant as Google Ads), then Test connection.',
    ],
  },
}

const VALID_KEYS: ExtKey[] = ['meta-ads', 'google-ads', 'search-console']

export function ExtensionsPage() {
  const { slug } = useParams<{ slug?: string }>()
  const navigate = useNavigate()
  const toast = useToast()
  const qc = useQueryClient()

  const activeKey: ExtKey = VALID_KEYS.includes(slug as ExtKey) ? (slug as ExtKey) : 'meta-ads'
  const meta = META[activeKey]
  useDocumentTitle(`${meta.label} · Extensions`)

  const [searchParams] = useSearchParams()
  const [days, setDays] = useState<7 | 30>(30)
  const [fieldDraft, setFieldDraft] = useState<Record<string, string>>({})
  const [secretDraft, setSecretDraft] = useState<Record<string, string>>({})

  const listQuery = useQuery<{ extensions: ExtView[] }>({
    queryKey: ['extensions'],
    queryFn: async () => (await api.get('/api/extensions')).data,
  })

  const current = listQuery.data?.extensions?.find((e) => e.key === activeKey)

  useEffect(() => {
    setFieldDraft(current?.fields ? { ...current.fields } : {})
    setSecretDraft({})
  }, [activeKey, current?.updatedAt])

  const metricsQuery = useQuery<ExtMetrics>({
    queryKey: ['extension-metrics', activeKey, days],
    enabled: Boolean(current?.configured),
    retry: false,
    queryFn: async () => (await api.get(`/api/extensions/${activeKey}/metrics`, { params: { days } })).data,
  })

  const saveMut = useMutation({
    mutationFn: async () => (await api.put(`/api/extensions/${activeKey}`, { fields: fieldDraft, secrets: secretDraft })).data,
    onSuccess: () => {
      toast.toast('success', `${meta.label} settings saved (secrets encrypted).`)
      setSecretDraft({})
      qc.invalidateQueries({ queryKey: ['extensions'] })
      qc.invalidateQueries({ queryKey: ['extension-metrics', activeKey] })
    },
    onError: (err) => toast.toast('error', apiError(err)),
  })

  const testMut = useMutation({
    mutationFn: async () => (await api.post(`/api/extensions/${activeKey}/test`)).data,
    onSuccess: (res) => {
      if (res.success) toast.toast('success', `${meta.label} connected successfully.`)
      else toast.toast('error', res.extension?.lastError || 'Connection failed.')
      qc.invalidateQueries({ queryKey: ['extensions'] })
      qc.invalidateQueries({ queryKey: ['extension-metrics', activeKey] })
    },
    onError: (err) => toast.toast('error', apiError(err)),
  })

  const disconnectMut = useMutation({
    mutationFn: async () => (await api.delete(`/api/extensions/${activeKey}`)).data,
    onSuccess: () => {
      toast.toast('success', `${meta.label} disconnected and credentials removed.`)
      setFieldDraft({})
      setSecretDraft({})
      qc.invalidateQueries({ queryKey: ['extensions'] })
      qc.invalidateQueries({ queryKey: ['extension-metrics', activeKey] })
    },
    onError: (err) => toast.toast('error', apiError(err)),
  })

  const connectMut = useMutation({
    mutationFn: async () => (await api.get('/api/extensions/google/oauth/url', { params: { key: activeKey } })).data,
    onSuccess: (res) => {
      if (res.authUrl) window.location.href = res.authUrl
      else toast.toast('error', 'Google did not return an authorization URL.')
    },
    onError: (err) => toast.toast('error', apiError(err)),
  })

  useEffect(() => {
    const g = searchParams.get('google')
    if (!g) return
    if (g === 'connected') toast.toast('success', 'Google connected. Refresh token saved for Ads + Search Console — click Test connection.')
    else toast.toast('error', searchParams.get('reason') || 'Google connection failed.')
    qc.invalidateQueries({ queryKey: ['extensions'] })
    navigate(`/extensions/${activeKey}`, { replace: true })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams])

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault()
    saveMut.mutate()
  }

  const isGsc = activeKey === 'search-console'
  const summary = metricsQuery.data?.summary || null
  const rows = metricsQuery.data?.rows || []

  return (
    <div className="ext-page">
      <header className="ext-header">
        <div>
          <span className="ext-eyebrow">Extensions · Marketing &amp; Search</span>
          <h1 className="ext-title">
            {meta.icon(28)}
            <span>{meta.label}</span>
          </h1>
          <p className="ext-subtitle">{current?.description || ''}</p>
        </div>

        <div className="ext-header-actions">
          <div className="ext-period-seg" role="group" aria-label="Metrics window">
            <button type="button" aria-pressed={days === 7} className={days === 7 ? 'active' : ''} onClick={() => setDays(7)}>7 days</button>
            <button type="button" aria-pressed={days === 30} className={days === 30 ? 'active' : ''} onClick={() => setDays(30)}>30 days</button>
          </div>
          {current?.configured && (
            <>
              <button type="button" className="button button-secondary button-small" disabled={testMut.isPending} onClick={() => testMut.mutate()}>
                <Icon name="refresh" size={13} />
                <span>{testMut.isPending ? 'Testing…' : 'Test connection'}</span>
              </button>
              <button type="button" className="button button-secondary button-small" disabled={disconnectMut.isPending} onClick={() => disconnectMut.mutate()}>
                Disconnect
              </button>
            </>
          )}
        </div>
      </header>

      {/* Extension tabs matching sidebar */}
      <nav className="ext-tabs" aria-label="Connected extensions">
        {VALID_KEYS.map((k) => {
          const item = listQuery.data?.extensions?.find((e) => e.key === k)
          const st = item?.status || 'NOT_CONFIGURED'
          return (
            <button
              key={k}
              type="button"
              aria-pressed={activeKey === k}
              className={`ext-tab ${activeKey === k ? 'active' : ''}`}
              onClick={() => navigate(`/extensions/${k}`)}
            >
              {META[k].icon(18)}
              <span>{META[k].label}</span>
              <span className={`ext-dot ${st === 'CONNECTED' ? 'is-ok' : st === 'ERROR' ? 'is-err' : ''}`} />
            </button>
          )
        })}
      </nav>

      {listQuery.isLoading ? (
        <LoadingState label={`Loading ${meta.label}…`} />
      ) : (
        <>
          {/* Connection status bar */}
          <div className={`ext-status-bar ${current?.status === 'CONNECTED' ? 'is-ok' : current?.status === 'ERROR' ? 'is-err' : ''}`}>
            <div>
              <strong>
                {current?.status === 'CONNECTED'
                  ? `Connected${current.accountName ? ` · ${current.accountName}` : ''}`
                  : current?.status === 'ERROR'
                    ? 'Connection error'
                    : 'Not connected'}
              </strong>
              <span>
                {current?.status === 'ERROR'
                  ? current.lastError || 'Check credentials and test again.'
                  : current?.status === 'CONNECTED'
                    ? `Last verified ${current.lastTestedAt ? new Date(current.lastTestedAt).toLocaleString('en-IN') : 'just now'}`
                    : 'Credentials are stored encrypted (AES-256-GCM) on the server and never returned in plaintext.'}
              </span>
            </div>
            <span className={`tone-chip ${current?.status === 'CONNECTED' ? 'tone-chip--success' : current?.status === 'ERROR' ? 'tone-chip--danger' : ''}`}>
              {current?.status === 'CONNECTED' ? 'Live' : current?.status === 'ERROR' ? 'Error' : 'Setup required'}
            </span>
          </div>

          {/* Live Metrics */}
          <section className="ext-kpi-grid" aria-label={`${meta.label} metrics`}>
            {isGsc ? (
              <>
                <div className="ext-kpi"><span>Organic clicks</span><strong>{summary ? Math.round(summary.clicks || 0).toLocaleString('en-IN') : '—'}</strong><small>Last {days} days</small></div>
                <div className="ext-kpi"><span>Impressions</span><strong>{summary ? Math.round(summary.impressions || 0).toLocaleString('en-IN') : '—'}</strong><small>Google Search</small></div>
                <div className="ext-kpi"><span>Avg CTR</span><strong>{summary ? `${(summary.ctr || 0).toFixed(2)}%` : '—'}</strong><small>Clicks / Impressions</small></div>
                <div className="ext-kpi"><span>Avg position</span><strong>{summary ? (summary.position || 0).toFixed(1) : '—'}</strong><small>Top queries</small></div>
              </>
            ) : (
              <>
                <div className="ext-kpi"><span>Ad spend</span><strong>{summary ? formatMoney(summary.spend || 0, current?.currency || 'INR') : '—'}</strong><small>Last {days} days</small></div>
                <div className="ext-kpi"><span>Clicks</span><strong>{summary ? Math.round(summary.clicks || 0).toLocaleString('en-IN') : '—'}</strong><small>{summary ? `${(summary.ctr || 0).toFixed(2)}% CTR` : 'Not synced'}</small></div>
                <div className="ext-kpi"><span>Conversions</span><strong>{summary ? Math.round(summary.conversions || 0).toLocaleString('en-IN') : '—'}</strong><small>{summary ? formatMoney(summary.revenue || 0, current?.currency || 'INR') : 'No data yet'}</small></div>
                <div className="ext-kpi"><span>ROAS</span><strong>{summary ? `${(summary.roas || 0).toFixed(2)}×` : '—'}</strong><small>Revenue / Ad spend</small></div>
              </>
            )}
          </section>

          <div className="ext-two-col">
            {/* Credentials Form */}
            <form className="ext-card" onSubmit={handleSubmit}>
              <h2 className="ext-card-title">API credentials</h2>
              <p className="ext-card-sub">Stored encrypted in database settings. Leave any secret blank to keep the existing saved value.</p>

              <div className="ext-form-grid">
                {meta.fields.map((f) => (
                  <label key={f.key} className="ext-field">
                    <span>{f.label}</span>
                    <input
                      type="text"
                      placeholder={f.placeholder}
                      value={fieldDraft[f.key] || ''}
                      onChange={(e) => setFieldDraft((prev) => ({ ...prev, [f.key]: e.target.value }))}
                    />
                    <small>{f.help}</small>
                  </label>
                ))}
                {meta.secrets.map((s) => {
                  const st = current?.secretStatus?.[s.key]
                  return (
                    <label key={s.key} className="ext-field">
                      <span className="ext-field-head">
                        <span>{s.label}</span>
                        {st?.set && <em className="ext-saved-mask">Saved {st.masked}</em>}
                      </span>
                      <input
                        type="password"
                        autoComplete="new-password"
                        placeholder={st?.set ? 'Leave blank to keep saved secret' : s.placeholder}
                        value={secretDraft[s.key] || ''}
                        onChange={(e) => setSecretDraft((prev) => ({ ...prev, [s.key]: e.target.value }))}
                      />
                      <small>{s.help}</small>
                    </label>
                  )
                })}
              </div>

              <div className="ext-form-actions">
                <button type="submit" className="button button-primary" disabled={saveMut.isPending}>
                  {saveMut.isPending ? 'Saving…' : 'Save credentials'}
                </button>
                {activeKey !== 'meta-ads' && (
                  <button type="button" className="button button-secondary" disabled={connectMut.isPending} onClick={() => connectMut.mutate()}>
                    {connectMut.isPending ? 'Opening Google…' : 'Connect with Google'}
                  </button>
                )}
              </div>
            </form>

            {/* Right column: Performance table + Setup guide */}
            <div className="ext-side-stack">
              <section className="ext-card">
                <h2 className="ext-card-title">{isGsc ? 'Top search queries' : 'Top campaigns'}</h2>
                {metricsQuery.isError ? (
                  <p className="ext-empty-msg">{apiError(metricsQuery.error)}</p>
                ) : rows.length === 0 ? (
                  <p className="ext-empty-msg">
                    {current?.configured
                      ? `No ${isGsc ? 'search queries' : 'campaign spend'} returned for the last ${days} days.`
                      : `Connect ${meta.label} to inspect live ${isGsc ? 'organic keywords and clicks' : 'campaign spend, clicks, and ROAS'}.`}
                  </p>
                ) : (
                  <div className="ext-table-wrap">
                    <table className="ext-table">
                      <thead>
                        <tr>
                          <th>{isGsc ? 'Query' : 'Campaign'}</th>
                          <th style={{ textAlign: 'right' }}>Clicks</th>
                          <th style={{ textAlign: 'right' }}>{isGsc ? 'CTR' : 'Spend'}</th>
                          <th style={{ textAlign: 'right' }}>{isGsc ? 'Pos' : 'ROAS'}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {rows.slice(0, 10).map((r, i) => (
                          <tr key={`${r.label}-${i}`}>
                            <td>{r.label}</td>
                            <td style={{ textAlign: 'right' }}>{Math.round(r.clicks || 0).toLocaleString('en-IN')}</td>
                            <td style={{ textAlign: 'right' }}>
                              {isGsc ? `${Number(r.ctr || 0).toFixed(1)}%` : formatMoney(r.spend || 0, current?.currency || 'INR')}
                            </td>
                            <td style={{ textAlign: 'right' }}>
                              {isGsc ? Number(r.position || 0).toFixed(1) : `${Number(r.roas || 0).toFixed(2)}×`}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>

              <section className="ext-card">
                <h2 className="ext-card-title">Setup checklist</h2>
                <ol className="ext-guide-list">
                  {meta.guide.map((step, i) => <li key={i}>{step}</li>)}
                </ol>
              </section>
            </div>
          </div>
        </>
      )}
    </div>
  )
}
