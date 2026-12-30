import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from 'react'
import { Icon } from './UI'
import { SupportCasePanel } from './SupportCasePanel'
import type { InboundEmail, SupportActionType } from '../shared/types'
import { carrierTrackingUrl, formatDate, formatMoney, isVelocityCourier } from '../shared/lib'
import './HelpdeskTicketView.css'

type CenterTab = 'ACTIVITY' | 'EMAILS' | 'COMMENTS' | 'ANALYTICS'

function initialsOf(name?: string | null): string {
  const parts = String(name || 'Y').trim().split(/\s+/).filter(Boolean)
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase()
  return (parts[0] || 'Y').slice(0, 2).toUpperCase()
}

function relativeMins(mins?: number | null): string {
  if (mins === null || mins === undefined) return '—'
  if (mins < 60) return `${mins}m`
  const h = Math.floor(mins / 60)
  const m = mins % 60
  return m ? `${h}h ${m}m` : `${h}h`
}

function dueLabel(dueIso: string, state: string, durationMins: number | null): string {
  if (state === 'FULFILLED') return `Met in ${relativeMins(durationMins)}`
  const diffMins = Math.round((Date.parse(dueIso) - Date.now()) / 60_000)
  if (diffMins < 0) return `Overdue ${relativeMins(Math.abs(diffMins))}`
  return `Due ${relativeMins(diffMins)}`
}

const CATEGORY_LABELS: Array<[InboundEmail['category'], string]> = [
  ['ORDER_STATUS', 'Order status'],
  ['TRANSIT_DELAY', 'Delivery delay'],
  ['RETURN_REQUEST', 'Return'],
  ['EXCHANGE_REQUEST', 'Exchange'],
  ['REFUND_STATUS', 'Refund status'],
  ['DAMAGED_ITEM', 'Damaged item'],
  ['CANCELLATION', 'Cancel order'],
  ['GENERAL_INQUIRY', 'Something else'],
]

const ASSISTANT_STAGE_LABELS = {
  ASKED_REASON: 'asked why they want to return it',
  OFFERED_EXCHANGE: 'offered a free exchange',
  ASKED_PHOTOS: 'asked for photos; needs your check',
  CONFIRMED_EXCHANGE: 'exchange accepted; confirm stock and book pickup',
  ARRANGING_RETURN: 'return requested; book the pickup',
}

function timeOnly(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return d.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', hour12: true })
}

function dateDividerLabel(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const dayKey = (t: Date) => new Date(t.getTime() + 5.5 * 3600_000).toISOString().slice(0, 10)
  const target = dayKey(d)
  const today = dayKey(new Date())
  const yesterday = dayKey(new Date(Date.now() - 86400_000))
  if (target === today) return 'Today'
  if (target === yesterday) return 'Yesterday'
  return d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })
}

/** XSS-safe inline renderer that linkifies https:// URLs without dangerouslySetInnerHTML. */
function renderMessageBody(text: string): ReactNode {
  const parts = String(text || '').split(/(https?:\/\/[^\s<>'"]+)/g)
  return parts.map((part, idx) =>
    /^https?:\/\//i.test(part) ? (
      <a key={idx} href={part} target="_blank" rel="noreferrer" className="hd-inline-link">
        {part}
      </a>
    ) : (
      part
    )
  )
}

export interface HelpdeskTicketViewProps {
  ticket: InboundEmail
  replyText: string
  replySubject: string
  setReplyText: (v: string) => void
  setReplySubject: (v: string) => void
  learnPatternToggle: boolean
  setLearnPatternToggle: (v: boolean) => void
  markResolvedToggle: boolean
  setMarkResolvedToggle: (v: boolean) => void
  onSendReply: (e: FormEvent) => void
  sendingReply: boolean
  onRebuildDraft: () => void
  rebuildingDraft: boolean
  onReanalyze: () => void
  reanalyzing: boolean
  onUpdateTicket: (patch: {
    status?: string
    urgency?: string
    assignee?: string | null
    ticketType?: string
    tags?: string[]
    orderNumber?: string
    category?: string
  }) => void
  onRunAction: (type: SupportActionType) => void
  runningAction: SupportActionType | null
  onAddComment: (body: string) => Promise<void>
  addingComment: boolean
  onSendCodLink: (returnId?: number) => void
  sendingCodLink: boolean
  onOpenOrder: (orderId: number) => void
  onSelectTicket: (ticketId: number) => void
  recentCustomerTickets?: Array<{
    id: number
    subject: string
    displaySubject?: string
    shopifyOrderName?: string | null
    status: string
    urgency: string
    createdAt: string
  }>
  customerMemory30d?: any
  ticketMemory30d?: any
  gmailConnected?: boolean
  gmailCanSend?: boolean
  connectedEmail?: string
  onOpenGmailSettings?: () => void
  onCopyCodLink: (link: string) => void
}

export function HelpdeskTicketView({
  ticket,
  replyText,
  replySubject,
  setReplyText,
  setReplySubject,
  learnPatternToggle,
  setLearnPatternToggle,
  markResolvedToggle,
  setMarkResolvedToggle,
  onSendReply,
  sendingReply,
  onRebuildDraft,
  rebuildingDraft,
  onReanalyze,
  reanalyzing,
  onUpdateTicket,
  onRunAction,
  runningAction,
  onAddComment,
  addingComment,
  onSendCodLink,
  sendingCodLink,
  onOpenOrder,
  onSelectTicket,
  recentCustomerTickets = [],
  customerMemory30d,
  ticketMemory30d,
  gmailConnected = true,
  gmailCanSend = true,
  connectedEmail = 'contact@youthnic.com',
  onOpenGmailSettings,
  onCopyCodLink,
}: HelpdeskTicketViewProps) {
  const [centerTab, setCenterTab] = useState<CenterTab>('ACTIVITY')
  const [composerMode, setComposerMode] = useState<'REPLY' | 'COMMENT'>('REPLY')
  const [showSubject, setShowSubject] = useState(false)
  const [commentDraft, setCommentDraft] = useState('')
  const [tagInput, setTagInput] = useState('')
  const [orderLinkInput, setOrderLinkInput] = useState('')
  const [assigneeDraft, setAssigneeDraft] = useState(ticket.assignee || '')
  const [orderOpen, setOrderOpen] = useState(true)
  const [overviewOpen, setOverviewOpen] = useState(true)
  const endRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    setAssigneeDraft(ticket.assignee || '')
  }, [ticket.id, ticket.assignee])

  const messages = ticket.threadMessages && ticket.threadMessages.length > 0
    ? ticket.threadMessages
    : [{
        id: `in-${ticket.id}`,
        direction: 'INBOUND' as const,
        authorName: ticket.fromName || ticket.fromEmail,
        authorEmail: ticket.fromEmail,
        subject: ticket.subject,
        body: ticket.cleanLatestText || ticket.bodyText || '',
        quoted: null,
        createdAt: ticket.createdAt,
        via: 'EMAIL',
      }]
  const comments = ticket.comments || []

  const activityItems = [
    ...messages.map((m) => ({ kind: 'EMAIL' as const, at: m.createdAt, data: m })),
    ...comments.map((c) => ({ kind: 'COMMENT' as const, at: c.createdAt, data: c })),
  ].sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime())

  const visibleItems =
    centerTab === 'ACTIVITY'
      ? activityItems
      : centerTab === 'EMAILS'
        ? activityItems.filter((it) => it.kind === 'EMAIL')
        : activityItems.filter((it) => it.kind === 'COMMENT')

  useEffect(() => {
    if (centerTab !== 'ANALYTICS') {
      endRef.current?.scrollIntoView({ block: 'end' })
    }
  }, [ticket.id, visibleItems.length, centerTab])

  const displaySubject = ticket.displaySubject || ticket.subject
  const statusClass =
    ticket.status === 'OPEN'
      ? 'is-open'
      : ticket.status === 'RESOLVED' || ticket.status === 'CLOSED'
        ? 'is-resolved'
        : ticket.status === 'REPLIED'
          ? 'is-replied'
          : ''

  const order = ticket.order || null
  const primaryReturn = order?.returns?.[0] || null
  const exchangeAlert = ticket.aiAnalysis?.exchangeAlert || null
  const isCod = /cod|cash/i.test(String(order?.paymentMethod || ''))
  const codDetailsSaved =
    primaryReturn?.refundDetails && !primaryReturn.refundDetails.purgedAt
      ? primaryReturn.refundDetails
      : null
  const trace = ticket.agentTrace || null
  // Say what actually read the email; keyword rules are not the model.
  const modelLabel = !trace?.modelUsed
    ? 'model not recorded'
    : /autonomous harness/i.test(trace.modelUsed)
      ? 'keyword rules'
      : trace.modelUsed.replace('muse-spark-1.3-contributor', 'muse-1.3')
  const confidence = ticket.aiAnalysis?.confidence
  const confidenceLabel = typeof confidence === 'number' ? `${Math.round(confidence * 100)}%` : null
  const tags = ticket.tags || []
  const assistantStage = ticket.aiAnalysis?.returnFlow?.stage
  const isThreadedReply = Boolean(ticket.aiAnalysis?.gmailThreadId || ticket.aiAnalysis?.rfcMessageId)
  const isResolved = ticket.status === 'RESOLVED' || ticket.status === 'CLOSED'
  const awb = order?.shipment?.waybillNumber || ''
  const trackingUrl = awb ? carrierTrackingUrl(order?.shipment?.courier, awb) : null
  const courierName = awb
    ? isVelocityCourier(order?.shipment?.courier, undefined, awb)
      ? 'Velocity'
      : order?.shipment?.courier || 'Delhivery'
    : 'Unassigned'
  const summaryText = exchangeAlert?.isCritical
    ? exchangeAlert.reason
    : ticket.issueSummary || ticket.flagReason || displaySubject

  const handleCommentSubmit = async (e: FormEvent) => {
    e.preventDefault()
    const trimmed = commentDraft.trim()
    if (!trimmed) return
    await onAddComment(trimmed)
    setCommentDraft('')
  }

  const insertLinkIntoReply = (label: string, url: string) => {
    setComposerMode('REPLY')
    if (replyText.includes(url)) return
    const sep = replyText.trim() ? '\n\n' : ''
    setReplyText(`${replyText.trimEnd()}${sep}${label}: ${url}`)
  }

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>, mode: 'REPLY' | 'COMMENT') => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault()
      if (mode === 'REPLY' && replyText.trim() && !sendingReply && gmailConnected && gmailCanSend) {
        onSendReply(e as unknown as FormEvent)
      } else if (mode === 'COMMENT' && commentDraft.trim() && !addingComment) {
        handleCommentSubmit(e as unknown as FormEvent)
      }
    }
  }

  const handleAddTag = (e: FormEvent) => {
    e.preventDefault()
    const next = tagInput.trim()
    if (!next || tags.includes(next)) {
      setTagInput('')
      return
    }
    onUpdateTicket({ tags: [...tags, next] })
    setTagInput('')
  }

  let prevDay = ''

  return (
    <div className="hd-shell">
      {/* ── Center Gmail / Frappe Helpdesk Chat Column ── */}
      <div className="hd-main">
        <header className="hd-header">
          <div className="hd-breadcrumb">
            <span className="mono" style={{ fontSize: '11.5px' }}>{ticket.ticketNumber || `#${ticket.id}`}</span>
            <span aria-hidden="true">/</span>
            <span className="hd-breadcrumb-title" title={ticket.subject}>{displaySubject}</span>
          </div>
          <div className="hd-header-right">
            <button
              type="button"
              className="hd-icon-btn"
              disabled={reanalyzing}
              onClick={onReanalyze}
              title="Re-run Muse LLM 3-agent pipeline (Sanitizer → Muse Analyst → Grounding Guard)"
            >
              <Icon name="refresh" size={12} />
              <span>{reanalyzing ? 'Analyzing…' : 'Muse'}</span>
            </button>
            {!isResolved && (
              <button
                type="button"
                className="hd-icon-btn is-resolve"
                onClick={() => onUpdateTicket({ status: 'RESOLVED' })}
                title="Mark this ticket resolved"
              >
                <Icon name="check" size={12} />
                <span>Resolve</span>
              </button>
            )}
            <select
              aria-label="Ticket status"
              className={`hd-status-select ${statusClass}`}
              value={ticket.status}
              onChange={(e) => onUpdateTicket({ status: e.target.value })}
            >
              <option value="OPEN">Open</option>
              <option value="IN_REVIEW">In review</option>
              <option value="REPLIED">Replied</option>
              <option value="RESOLVED">Resolved</option>
              <option value="CLOSED">Closed</option>
            </select>
          </div>
        </header>

        <nav className="hd-tabs" aria-label="Ticket views">
          <div className="hd-tabs-list">
            {([
              ['ACTIVITY', 'Activity', activityItems.length],
              ['EMAILS', 'Emails', messages.length],
              ['COMMENTS', 'Comments', comments.length],
              ['ANALYTICS', 'Analytics', null],
            ] as Array<[CenterTab, string, number | null]>).map(([key, label, count]) => (
              <button
                key={key}
                type="button"
                className={`hd-tab ${centerTab === key ? 'is-active' : ''}`}
                aria-pressed={centerTab === key}
                onClick={() => setCenterTab(key)}
              >
                <span>{label}</span>
                {count !== null && <span className="hd-tab-count">{count}</span>}
              </button>
            ))}
          </div>
          <span className="hd-model-pill" title="Active LLM pipeline">
            <span className="mono">{modelLabel}</span>
            {confidenceLabel && `· ${confidenceLabel}`}
          </span>
        </nav>

        {/* Pinned compact Issue Summary strip — always visible above the chat! */}
        <div className={`hd-summary-strip ${exchangeAlert?.isCritical ? 'is-critical' : ''}`}>
          <div className="hd-summary-strip-copy">
            <strong>{exchangeAlert?.isCritical ? 'Critical: ' : 'Summary: '}</strong>
            <span>{summaryText.replace(/^CRITICAL:\s*/i, '')}</span>
            {assistantStage && (
              <span style={{ display: 'block', fontSize: '11px', marginTop: '2px', fontWeight: 500 }}>
                AI assistant: {ASSISTANT_STAGE_LABELS[assistantStage]}
              </span>
            )}
            {ticket.needsHuman && ticket.needsHumanReason && (
              <span style={{ display: 'block', fontSize: '11px', marginTop: '2px', color: exchangeAlert?.isCritical ? 'inherit' : 'var(--tone-danger-fg)', fontWeight: 500 }}>
                Action needed: {ticket.needsHumanReason}
              </span>
            )}
          </div>
          <div className="hd-summary-strip-actions">
            {isCod && primaryReturn && !primaryReturn.isExchange && (
              codDetailsSaved ? (
                <span className="tone-chip tone-chip--success" style={{ fontSize: '11px' }}>
                  Payout saved · {codDetailsSaved.masked}
                </span>
              ) : (
                <button
                  type="button"
                  className="hd-icon-btn"
                  disabled={sendingCodLink}
                  onClick={() => onSendCodLink(primaryReturn.id)}
                >
                  {sendingCodLink ? 'Sending…' : 'Send COD form & close'}
                </button>
              )
            )}
            {order && (
              <button type="button" className="hd-icon-btn" onClick={() => onOpenOrder(order.id)}>
                {order.shopifyOrderName}
              </button>
            )}
          </div>
        </div>

        {/* Scrollable Gmail-style Chat Box */}
        <div className="hd-body" role="log" aria-label="Ticket conversation">
          {centerTab === 'ANALYTICS' ? (
            <>
              <div className="hd-analytics-grid">
                <div className="hd-stat-box">
                  <div className="hd-stat-label">Model or rules</div>
                  <div className="hd-stat-value mono">{modelLabel}</div>
                </div>
                <div className="hd-stat-box">
                  <div className="hd-stat-label">Confidence &amp; circuit breaker</div>
                  <div className="hd-stat-value">
                    {confidenceLabel || 'Not recorded'} · {trace?.circuitState || 'CLOSED'}
                    {trace?.fallbackUsed ? ' (fallback)' : ''}
                  </div>
                </div>
                <div className="hd-stat-box">
                  <div className="hd-stat-label">Human review gate</div>
                  <div className="hd-stat-value">
                    {ticket.needsHuman ? ticket.needsHumanReason || 'Required' : 'Eligible for auto-handle'}
                  </div>
                </div>
                <div className="hd-stat-box">
                  <div className="hd-stat-label">Trace &amp; latency</div>
                  <div className="hd-stat-value mono">
                    {trace?.traceId || `legacy-${ticket.id}`} · {trace?.totalLatencyMs ?? 0}ms
                  </div>
                </div>
              </div>

              {trace?.spans && trace.spans.length > 0 && (
                <section>
                  <h4 style={{ margin: '0 0 6px', fontSize: '12px', color: 'var(--ink)' }}>Multi-agent pipeline spans</h4>
                  <div style={{ display: 'grid', gap: '5px' }}>
                    {trace.spans.map((sp, i) => (
                      <div key={`${sp.agent}-${i}`} className="hd-span-row">
                        <div>
                          <strong className="mono" style={{ fontSize: '11.5px' }}>{sp.agent}</strong>
                          {sp.note && <div style={{ fontSize: '11px', color: 'var(--muted)' }}>{sp.note}</div>}
                        </div>
                        <span className="hd-tag">{sp.status} · {sp.latencyMs}ms</span>
                      </div>
                    ))}
                  </div>
                </section>
              )}

              <section className="hd-stat-box">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
                  <strong style={{ fontSize: '12px', color: 'var(--ink)' }}>30-day Firebase learning memory</strong>
                  <span className="hd-meta">
                    Expires {ticketMemory30d?.expiresAt || customerMemory30d?.expiresAt ? formatDate(ticketMemory30d?.expiresAt || customerMemory30d?.expiresAt) : 'in 30 days'}
                  </span>
                </div>
                {customerMemory30d?.learnedFacts?.length > 0 ? (
                  <ul className="hd-fact-list">
                    {customerMemory30d.learnedFacts.map((f: any, idx: number) => (
                      <li key={idx}>
                        {typeof f === 'string' ? f : f.fact}
                        {typeof f !== 'string' && f.source && <span className="hd-meta"> ({f.source})</span>}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="hd-meta" style={{ margin: 0 }}>
                    No facts saved yet. Replying or clicking Muse saves learned lessons to Firestore &amp; RTDB for 30 days.
                  </p>
                )}
                {ticketMemory30d?.learnedLessons?.length > 0 && (
                  <div style={{ marginTop: '8px' }}>
                    <div className="hd-stat-label" style={{ marginBottom: '4px' }}>Ticket lessons</div>
                    <ul className="hd-fact-list">
                      {ticketMemory30d.learnedLessons.map((lesson: string, i: number) => (
                        <li key={i}>{lesson}</li>
                      ))}
                    </ul>
                  </div>
                )}
              </section>
            </>
          ) : (
            <>
              {visibleItems.map((item, idx) => {
                const day = dateDividerLabel(item.at)
                const showDivider = day && day !== prevDay
                prevDay = day

                if (item.kind === 'COMMENT') {
                  const c = item.data
                  return (
                    <div key={c.id || idx} style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                      {showDivider && <div className="hd-date-divider"><span>{day}</span></div>}
                      <div className="hd-chat-row is-comment">
                        <div className="hd-avatar is-comment" aria-hidden="true">
                          <Icon name="message" size={13} />
                        </div>
                        <div className="hd-bubble is-comment">
                          <div className="hd-bubble-head">
                            <span>
                              <span className="hd-author">{c.authorName}</span>{' '}
                              <span className="hd-meta">· Internal note (not emailed)</span>
                            </span>
                            <span className="hd-meta">{timeOnly(c.createdAt)}</span>
                          </div>
                          <p className="hd-message-text">{renderMessageBody(c.body)}</p>
                        </div>
                      </div>
                    </div>
                  )
                }

                const m = item.data
                const isOut = m.direction === 'OUTBOUND'
                return (
                  <div key={m.id || idx} style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                    {showDivider && <div className="hd-date-divider"><span>{day}</span></div>}
                    <div className={`hd-chat-row ${isOut ? 'is-outbound' : 'is-inbound'}`}>
                      <div className={`hd-avatar ${isOut ? 'is-agent' : ''}`} aria-hidden="true">
                        {initialsOf(m.authorName)}
                      </div>
                      <div className={`hd-bubble ${isOut ? 'is-outbound' : ''}`}>
                        <div className="hd-bubble-head">
                          <span>
                            <span className="hd-author">{m.authorName}</span>{' '}
                            <span className="hd-meta">
                              {isOut ? `<${m.authorEmail}>` : `<${m.authorEmail}>`}
                            </span>
                          </span>
                          <span className="hd-meta">{timeOnly(m.createdAt)}</span>
                        </div>
                        {!isOut && idx === 0 && ticket.lastYouthnicNote && (
                          <div className="hd-prior-note">
                            <strong>Prior Youthnic reply:</strong> {ticket.lastYouthnicNote}
                          </div>
                        )}
                        <p className="hd-message-text">{renderMessageBody(m.body)}</p>
                        {m.quoted && (
                          <details className="hd-quoted">
                            <summary>••• Quoted history</summary>
                            <pre>{m.quoted}</pre>
                          </details>
                        )}
                        {isOut && (
                          <div className="hd-bubble-foot">
                            <span>
                              {m.via === 'AUTO_REPLY'
                                ? 'Via Gmail (auto)'
                                : m.via === 'RESEND'
                                  ? 'Via Resend (legacy)'
                                  : m.via === 'WHATSAPP'
                                    ? 'Via WhatsApp'
                                    : 'Via Gmail'}
                            </span>
                            <span aria-hidden="true">✓✓</span>
                          </div>
                        )}
                      </div>
                    </div>
                  </div>
                )
              })}
              {centerTab === 'COMMENTS' && comments.length === 0 && (
                <div className="hd-meta" style={{ padding: '24px 0', textAlign: 'center' }}>
                  No internal notes yet. Switch the composer below to Comment for private team notes.
                </div>
              )}
              <div ref={endRef} />
            </>
          )}
        </div>

        {/* Sticky Docked Composer */}
        <div className="hd-composer">
          <div className="hd-composer-top">
            <div className="hd-composer-tabs" role="group" aria-label="Composer mode">
              <button
                type="button"
                className={`hd-mode-btn ${composerMode === 'REPLY' ? 'is-active' : ''}`}
                aria-pressed={composerMode === 'REPLY'}
                onClick={() => setComposerMode('REPLY')}
              >
                <Icon name="mail" size={11} />
                <span>Reply</span>
              </button>
              <button
                type="button"
                className={`hd-mode-btn is-comment ${composerMode === 'COMMENT' ? 'is-active' : ''}`}
                aria-pressed={composerMode === 'COMMENT'}
                onClick={() => setComposerMode('COMMENT')}
              >
                <Icon name="message" size={11} />
                <span>Comment</span>
              </button>
            </div>

            {composerMode === 'REPLY' && (
              <div className="hd-composer-tools">
                {ticket.codPortalLink && (
                  <button
                    type="button"
                    className="hd-icon-btn"
                    style={{ height: '24px', fontSize: '11px' }}
                    onClick={() => insertLinkIntoReply('Secure COD refund link', ticket.codPortalLink!)}
                  >
                    + COD link
                  </button>
                )}
                {trackingUrl && (
                  <button
                    type="button"
                    className="hd-icon-btn"
                    style={{ height: '24px', fontSize: '11px' }}
                    onClick={() => insertLinkIntoReply('Live tracking', trackingUrl)}
                  >
                    + Tracking link
                  </button>
                )}
                {!isThreadedReply && (
                  <button
                    type="button"
                    className="hd-icon-btn"
                    style={{ height: '24px', fontSize: '11px' }}
                    onClick={() => setShowSubject((v) => !v)}
                  >
                    {showSubject ? 'Hide subject' : 'Edit subject'}
                  </button>
                )}
                <button
                  type="button"
                  className="hd-icon-btn"
                  style={{ height: '24px', fontSize: '11px' }}
                  disabled={rebuildingDraft}
                  onClick={onRebuildDraft}
                >
                  {rebuildingDraft ? 'Rebuilding…' : 'Rebuild draft'}
                </button>
              </div>
            )}
          </div>

          {composerMode === 'REPLY' ? (
            <form onSubmit={onSendReply}>
              {(!gmailConnected || !gmailCanSend) && (
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '8px',
                    flexWrap: 'wrap',
                    fontSize: '11.5px',
                    color: 'var(--tone-warning-fg)',
                    background: 'var(--tone-warning-bg)',
                    border: '1px solid var(--tone-warning-line)',
                    borderRadius: '6px',
                    padding: '6px 10px',
                    marginBottom: '6px',
                  }}
                >
                  <span>
                    {!gmailConnected
                      ? 'Connect Gmail to send replies and links inside the customer thread.'
                      : 'Reconnect Gmail to grant send permission (gmail.send) for in-thread replies.'}
                  </span>
                  {onOpenGmailSettings && (
                    <button
                      type="button"
                      className="hd-icon-btn"
                      style={{ height: '22px', fontSize: '11px' }}
                      onClick={onOpenGmailSettings}
                    >
                      {!gmailConnected ? 'Connect Gmail' : 'Reconnect Gmail'}
                    </button>
                  )}
                </div>
              )}
              {showSubject && !isThreadedReply && (
                <input
                  aria-label="Reply email subject"
                  className="hd-composer-input"
                  value={replySubject}
                  onChange={(e) => setReplySubject(e.target.value)}
                  placeholder="Subject"
                />
              )}
              <div className="hd-composer-box">
                <textarea
                  aria-label="Reply message"
                  className="hd-composer-textarea"
                  value={replyText}
                  onChange={(e) => setReplyText(e.target.value)}
                  onKeyDown={(e) => handleKeyDown(e, 'REPLY')}
                  placeholder={`Reply in Gmail thread as ${connectedEmail}… (Ctrl+Enter to send)`}
                />
                <div className="hd-composer-foot">
                  <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', alignItems: 'center' }}>
                    <label className="hd-check">
                      <input
                        type="checkbox"
                        checked={learnPatternToggle}
                        onChange={(e) => setLearnPatternToggle(e.target.checked)}
                      />
                      <span>Learn (30d)</span>
                    </label>
                    <label className="hd-check">
                      <input
                        type="checkbox"
                        checked={markResolvedToggle}
                        onChange={(e) => setMarkResolvedToggle(e.target.checked)}
                      />
                      <span>Mark resolved</span>
                    </label>
                  </div>
                  <button
                    type="submit"
                    className="hd-send-btn"
                    disabled={sendingReply || !replyText.trim() || !gmailConnected || !gmailCanSend}
                  >
                    {sendingReply ? 'Sending…' : 'Send in Gmail'}
                  </button>
                </div>
              </div>
            </form>
          ) : (
            <form onSubmit={handleCommentSubmit}>
              <div className="hd-composer-box is-comment">
                <textarea
                  aria-label="Internal operator comment"
                  className="hd-composer-textarea"
                  value={commentDraft}
                  onChange={(e) => setCommentDraft(e.target.value)}
                  onKeyDown={(e) => handleKeyDown(e, 'COMMENT')}
                  placeholder="Internal note for dispatch, QC, or accounts (never emailed)… (Ctrl+Enter to save)"
                />
                <div className="hd-composer-foot">
                  <span className="hd-meta">Private team note</span>
                  <button
                    type="submit"
                    className="hd-send-btn"
                    style={{ background: '#b45309', color: '#ffffff' }}
                    disabled={addingComment || !commentDraft.trim()}
                  >
                    {addingComment ? 'Saving…' : 'Post note'}
                  </button>
                </div>
              </div>
            </form>
          )}
        </div>
      </div>

      {/* ── Right Flat Resolution Sidebar ── */}
      <aside className="hd-rail" aria-label="Ticket overview and order details">
        {/* Customer & SLA */}
        <section className="hd-rail-section">
          <div className="hd-customer-row">
            <div className="hd-avatar" aria-hidden="true">{initialsOf(ticket.fromName || ticket.fromEmail)}</div>
            <div style={{ minWidth: 0 }}>
              <div className="hd-customer-name">{ticket.fromName || ticket.fromEmail}</div>
              <div className="hd-customer-sub">{ticket.fromEmail}</div>
            </div>
          </div>

          {ticket.sla && (
            <div className="hd-sla-grid">
              <div className="hd-sla-chip">
                <span className="hd-sla-label">First response</span>
                <span className={`hd-sla-val ${ticket.sla.firstResponseState === 'FULFILLED' ? 'is-ok' : ticket.sla.firstResponseState === 'OVERDUE' ? 'is-overdue' : ''}`}>
                  {dueLabel(ticket.sla.firstResponseDueAt, ticket.sla.firstResponseState, ticket.sla.firstResponseDurationMinutes)}
                </span>
              </div>
              <div className="hd-sla-chip">
                <span className="hd-sla-label">Resolution</span>
                <span className={`hd-sla-val ${ticket.sla.resolutionState === 'FULFILLED' ? 'is-ok' : ticket.sla.resolutionState === 'OVERDUE' ? 'is-overdue' : ''}`}>
                  {dueLabel(ticket.sla.resolutionDueAt, ticket.sla.resolutionState, ticket.sla.resolutionDurationMinutes)}
                </span>
              </div>
            </div>
          )}
        </section>

        {ticket.caseFile && (
          <section className="hd-rail-section" aria-label="Case check">
            <div className="hd-rail-heading" style={{ cursor: 'default' }}>
              <span>Case check</span>
            </div>
            <SupportCasePanel caseFile={ticket.caseFile} onRunAction={onRunAction} running={runningAction} />
          </section>
        )}

        {/* Order & Product Details (above Overview for fast resolution!) */}
        <section className="hd-rail-section">
          <button
            type="button"
            className="hd-rail-heading"
            onClick={() => setOrderOpen((v) => !v)}
            aria-expanded={orderOpen}
          >
            <span>Order &amp; Product Details</span>
            <span>{orderOpen ? '−' : '+'}</span>
          </button>
          {orderOpen && (order ? (
            <div className="hd-order-card">
              <div className="hd-order-line">
                <strong className="mono" style={{ fontSize: '12.5px' }}>{order.shopifyOrderName}</strong>
                <button
                  type="button"
                  className="hd-icon-btn"
                  style={{ height: '24px', fontSize: '11px' }}
                  onClick={() => onOpenOrder(order.id)}
                >
                  Open order
                </button>
              </div>
              <div className="hd-order-line">
                <span className="hd-kv-label">Status</span>
                <span className="hd-tag">{order.status}</span>
              </div>
              <div className="hd-order-line">
                <span className="hd-kv-label">Total / Mode</span>
                <span style={{ fontWeight: 600 }}>{formatMoney(order.totalAmount)} · {order.paymentMethod || '—'}</span>
              </div>
              <div className="hd-order-line">
                <span className="hd-kv-label">Courier &amp; AWB</span>
                {trackingUrl ? (
                  <a href={trackingUrl} target="_blank" rel="noreferrer" className="mono hd-inline-link" style={{ fontSize: '11px' }}>
                    {courierName} · {awb}
                  </a>
                ) : (
                  <span className="hd-meta">{courierName}</span>
                )}
              </div>
              {primaryReturn && (
                <div className="hd-order-line">
                  <span className="hd-kv-label">Return</span>
                  <span className="mono" style={{ fontSize: '11px' }}>
                    {primaryReturn.returnStatus}{primaryReturn.returnWaybillNumber ? ` · ${primaryReturn.returnWaybillNumber}` : ''}
                  </span>
                </div>
              )}
              {(order.refundRrn || primaryReturn?.refundRrn) && (
                <div className="hd-order-line">
                  <span className="hd-kv-label">Refund RRN</span>
                  <span className="mono" style={{ fontSize: '11px', color: 'var(--tone-success-fg)', fontWeight: 600 }}>
                    {order.refundRrn || primaryReturn?.refundRrn}
                  </span>
                </div>
              )}

              {Array.isArray(order.items) && order.items.length > 0 && (
                <ul className="hd-product-list" aria-label="Order products">
                  {order.items.map((item) => (
                    <li key={item.id} className="hd-product-row">
                      {item.imageUrl ? (
                        <img src={item.imageUrl} alt={item.title} className="hd-product-img" loading="lazy" />
                      ) : (
                        <div className="hd-product-img hd-product-img-fallback" aria-hidden="true">
                          <Icon name="package" size={14} />
                        </div>
                      )}
                      <div className="hd-product-meta">
                        <div className="hd-product-title">{item.title}</div>
                        <div className="hd-product-sub">
                          {item.variantTitle ? `${item.variantTitle} · ` : ''}
                          {item.sku ? <span className="mono">{item.sku} · </span> : null}
                          Qty {item.quantity}
                          {item.price ? ` · ${formatMoney(item.price)}` : ''}
                        </div>
                      </div>
                    </li>
                  ))}
                </ul>
              )}

              {isCod && primaryReturn && !primaryReturn.isExchange && (
                codDetailsSaved ? (
                  <div className="tone-chip tone-chip--success" style={{ fontSize: '11px', marginTop: '4px', width: 'fit-content' }}>
                    Payout saved · {codDetailsSaved.masked}
                  </div>
                ) : (
                  <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginTop: '4px' }}>
                    {ticket.codPortalLink && (
                      <button
                        type="button"
                        className="hd-icon-btn"
                        style={{ height: '26px', fontSize: '11px' }}
                        onClick={() => onCopyCodLink(ticket.codPortalLink!)}
                      >
                        Copy COD link
                      </button>
                    )}
                    <button
                      type="button"
                      className="hd-send-btn"
                      style={{ height: '26px', fontSize: '11px', padding: '0 10px' }}
                      disabled={sendingCodLink}
                      onClick={() => onSendCodLink(primaryReturn.id)}
                    >
                      {sendingCodLink ? 'Sending…' : 'Send COD form & close'}
                    </button>
                  </div>
                )
              )}
            </div>
          ) : (
            <p className="hd-meta" style={{ margin: 0 }}>
              No order linked yet — paste an order # in Overview below.
            </p>
          ))}
        </section>

        {/* Overview Metadata */}
        <section className="hd-rail-section">
          <button
            type="button"
            className="hd-rail-heading"
            onClick={() => setOverviewOpen((v) => !v)}
            aria-expanded={overviewOpen}
          >
            <span>Overview</span>
            <span>{overviewOpen ? '−' : '+'}</span>
          </button>
          {overviewOpen && (
            <div className="hd-kv-list">
              <div className="hd-kv-row">
                <label className="hd-kv-label" htmlFor="hd-category">Customer wants</label>
                <select
                  id="hd-category"
                  className="hd-kv-select"
                  value={ticket.category}
                  onChange={(e) => onUpdateTicket({ category: e.target.value })}
                >
                  {CATEGORY_LABELS.map(([value, label]) => (
                    <option key={value} value={value}>{label}</option>
                  ))}
                </select>
              </div>
              <div className="hd-kv-row">
                <label className="hd-kv-label" htmlFor="hd-priority">Priority</label>
                <select
                  id="hd-priority"
                  className="hd-kv-select"
                  value={ticket.urgency}
                  onChange={(e) => onUpdateTicket({ urgency: e.target.value })}
                >
                  <option value="URGENT">Urgent</option>
                  <option value="HIGH">High</option>
                  <option value="NORMAL">Normal</option>
                  <option value="LOW">Low</option>
                </select>
              </div>
              <div className="hd-kv-row">
                <label className="hd-kv-label" htmlFor="hd-type">Type</label>
                <select
                  id="hd-type"
                  className="hd-kv-select"
                  value={ticket.ticketType || 'Question'}
                  onChange={(e) => onUpdateTicket({ ticketType: e.target.value })}
                >
                  <option value="Issue">Issue</option>
                  <option value="Return">Return</option>
                  <option value="Exchange">Exchange</option>
                  <option value="Refund">Refund</option>
                  <option value="Logistics">Logistics</option>
                  <option value="Question">Question</option>
                </select>
              </div>
              <div className="hd-kv-row">
                <label className="hd-kv-label" htmlFor="hd-assignee">Assignee</label>
                <input
                  id="hd-assignee"
                  className="hd-kv-input"
                  value={assigneeDraft}
                  placeholder="Unassigned"
                  onChange={(e) => setAssigneeDraft(e.target.value)}
                  onBlur={() => {
                    if ((assigneeDraft.trim() || null) !== (ticket.assignee || null)) {
                      onUpdateTicket({ assignee: assigneeDraft.trim() || null })
                    }
                  }}
                />
              </div>
              <div className="hd-kv-row">
                <label className="hd-kv-label" htmlFor="hd-link-order">Order #</label>
                <form
                  style={{ display: 'flex', gap: '4px' }}
                  onSubmit={(e) => {
                    e.preventDefault()
                    if (!orderLinkInput.trim()) return
                    onUpdateTicket({ orderNumber: orderLinkInput.trim() })
                    setOrderLinkInput('')
                  }}
                >
                  <input
                    id="hd-link-order"
                    className="hd-kv-input mono"
                    placeholder={order?.shopifyOrderName || '#26YOU...'}
                    value={orderLinkInput}
                    onChange={(e) => setOrderLinkInput(e.target.value)}
                  />
                  {orderLinkInput.trim() && (
                    <button type="submit" className="hd-icon-btn" style={{ height: '27px', padding: '0 7px', fontSize: '11px' }}>
                      Link
                    </button>
                  )}
                </form>
              </div>
              <div className="hd-kv-row" style={{ alignItems: 'flex-start' }}>
                <span className="hd-kv-label" style={{ paddingTop: '3px' }}>Tags</span>
                <div className="hd-tags">
                  {tags.map((tag) => (
                    <span key={tag} className="hd-tag">
                      {tag}
                      <button
                        type="button"
                        className="hd-tag-remove"
                        aria-label={`Remove tag ${tag}`}
                        onClick={() => onUpdateTicket({ tags: tags.filter((t) => t !== tag) })}
                      >
                        ×
                      </button>
                    </span>
                  ))}
                  <form onSubmit={handleAddTag}>
                    <input
                      aria-label="Add tag"
                      className="hd-kv-input"
                      style={{ width: '68px', height: '21px', fontSize: '10.5px' }}
                      placeholder="+ Tag"
                      value={tagInput}
                      onChange={(e) => setTagInput(e.target.value)}
                    />
                  </form>
                </div>
              </div>
            </div>
          )}
        </section>

        {/* Recent Tickets */}
        {recentCustomerTickets.length > 0 && (
          <section className="hd-rail-section">
            <div className="hd-rail-heading" style={{ cursor: 'default' }}>
              <span>Recent Tickets</span>
              <span className="hd-tab-count">{recentCustomerTickets.length}</span>
            </div>
            <div className="hd-recent-list">
              {recentCustomerTickets.map((rt) => (
                <button
                  key={rt.id}
                  type="button"
                  className="hd-recent-item"
                  onClick={() => onSelectTicket(rt.id)}
                >
                  <div style={{ minWidth: 0 }}>
                    <div className="hd-recent-title">{rt.displaySubject || rt.subject}</div>
                    <div className="hd-recent-meta">
                      {formatDate(rt.createdAt)} · #{rt.id}
                      {rt.shopifyOrderName ? ` · ${rt.shopifyOrderName}` : ''}
                    </div>
                  </div>
                  <span className="hd-tag" style={{ flexShrink: 0 }}>{rt.status}</span>
                </button>
              ))}
            </div>
          </section>
        )}
      </aside>
    </div>
  )
}
