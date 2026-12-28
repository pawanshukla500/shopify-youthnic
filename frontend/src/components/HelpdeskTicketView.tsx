import { useEffect, useState, type FormEvent } from 'react'
import { Icon } from './UI'
import type { InboundEmail } from '../shared/types'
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
  if (state === 'FULFILLED') return `Fulfilled in ${relativeMins(durationMins)}`
  const diffMins = Math.round((Date.parse(dueIso) - Date.now()) / 60_000)
  if (diffMins < 0) return `Overdue by ${relativeMins(Math.abs(diffMins))}`
  return `Due in ${relativeMins(diffMins)}`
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
  }) => void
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
  onAddComment,
  addingComment,
  onSendCodLink,
  sendingCodLink,
  onOpenOrder,
  onSelectTicket,
  recentCustomerTickets = [],
  customerMemory30d,
  ticketMemory30d,
  onCopyCodLink,
}: HelpdeskTicketViewProps) {
  const [centerTab, setCenterTab] = useState<CenterTab>('ACTIVITY')
  const [composerMode, setComposerMode] = useState<'REPLY' | 'COMMENT'>('REPLY')
  const [commentDraft, setCommentDraft] = useState('')
  const [tagInput, setTagInput] = useState('')
  const [orderLinkInput, setOrderLinkInput] = useState('')
  const [assigneeDraft, setAssigneeDraft] = useState(ticket.assignee || '')
  useEffect(() => {
    setAssigneeDraft(ticket.assignee || '')
  }, [ticket.id, ticket.assignee])
  const [overviewOpen, setOverviewOpen] = useState(true)
  const [orderOpen, setOrderOpen] = useState(true)

  const displaySubject = ticket.displaySubject || ticket.subject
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
  const trace = ticket.agentTrace || null
  const tags = ticket.tags || []

  const handleCommentSubmit = async (e: FormEvent) => {
    e.preventDefault()
    const trimmed = commentDraft.trim()
    if (!trimmed) return
    await onAddComment(trimmed)
    setCommentDraft('')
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

  const awb = order?.shipment?.waybillNumber || ''
  const trackingUrl = awb ? carrierTrackingUrl(order?.shipment?.courier, awb) : null
  const courierName = awb
    ? isVelocityCourier(order?.shipment?.courier, undefined, awb)
      ? 'Velocity'
      : order?.shipment?.courier || 'Delhivery'
    : 'Unassigned'

  return (
    <div className="hd-shell">
      {/* ── Center Ticket Workspace ── */}
      <div className="hd-main">
        <header className="hd-header">
          <div className="hd-breadcrumb">
            <span>Tickets</span>
            <span aria-hidden="true">/</span>
            <span className="hd-breadcrumb-title" title={ticket.subject}>{displaySubject}</span>
            <span className="mono" style={{ fontSize: '12px' }}>#{ticket.id}</span>
          </div>
          <div className="hd-header-right">
            <button
              type="button"
              className="button button-secondary"
              style={{ height: '30px', padding: '0 10px', fontSize: '12px' }}
              disabled={reanalyzing}
              onClick={onReanalyze}
              title="Re-run Muse LLM 3-agent pipeline (Sanitizer → Muse Analyst → Grounding Guard)"
            >
              <Icon name="refresh" size={12} />
              <span>{reanalyzing ? 'Analyzing…' : 'Muse analyze'}</span>
            </button>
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
        </nav>

        <div className="hd-body">
          {centerTab === 'ANALYTICS' ? (
            <>
              <div className="hd-analytics-grid">
                <div className="hd-stat-box">
                  <div className="hd-stat-label">Muse LLM model</div>
                  <div className="hd-stat-value mono">{trace?.modelUsed || 'muse-spark-1.3-contributor'}</div>
                </div>
                <div className="hd-stat-box">
                  <div className="hd-stat-label">Confidence &amp; circuit breaker</div>
                  <div className="hd-stat-value">
                    {Math.round((ticket.aiAnalysis?.confidence ?? 0.9) * 100)}% · {trace?.circuitState || 'CLOSED'}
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
                  <h4 style={{ margin: '0 0 8px', fontSize: '12.5px', color: 'var(--ink)' }}>Multi-agent pipeline spans</h4>
                  <div style={{ display: 'grid', gap: '6px' }}>
                    {trace.spans.map((sp, i) => (
                      <div key={`${sp.agent}-${i}`} className="hd-span-row">
                        <div>
                          <strong className="mono" style={{ fontSize: '12px' }}>{sp.agent}</strong>
                          {sp.note && <div style={{ fontSize: '11.5px', color: 'var(--muted)' }}>{sp.note}</div>}
                        </div>
                        <span className="hd-tag">{sp.status} · {sp.latencyMs}ms</span>
                      </div>
                    ))}
                  </div>
                </section>
              )}

              <section style={{ borderTop: '1px solid var(--line)', paddingTop: '12px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
                  <h4 style={{ margin: 0, fontSize: '12.5px', color: 'var(--ink)' }}>30-day Firebase learning memory</h4>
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
                    No customer facts stored yet. Replying or running Muse analyze saves learned facts to Firestore &amp; RTDB with a 30-day TTL.
                  </p>
                )}
                {ticketMemory30d?.learnedLessons?.length > 0 && (
                  <div style={{ marginTop: '10px' }}>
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
            (centerTab === 'ACTIVITY'
              ? activityItems
              : centerTab === 'EMAILS'
                ? activityItems.filter((it) => it.kind === 'EMAIL')
                : activityItems.filter((it) => it.kind === 'COMMENT')
            ).map((item, idx) => {
              if (item.kind === 'COMMENT') {
                const c = item.data
                return (
                  <div key={c.id || idx} className="hd-event">
                    <div className="hd-avatar is-comment" aria-hidden="true">
                      <Icon name="message" size={13} />
                    </div>
                    <div className="hd-card is-comment">
                      <div className="hd-card-head">
                        <span>
                          <span className="hd-author">{c.authorName}</span>{' '}
                          <span className="hd-meta">added an internal note (not emailed)</span>
                        </span>
                        <span className="hd-meta">{formatDate(c.createdAt)}</span>
                      </div>
                      <p className="hd-message-text">{c.body}</p>
                    </div>
                  </div>
                )
              }
              const m = item.data
              const isOut = m.direction === 'OUTBOUND'
              return (
                <div key={m.id || idx} className="hd-event">
                  <div className={`hd-avatar ${isOut ? 'is-agent' : ''}`} aria-hidden="true">
                    {initialsOf(m.authorName)}
                  </div>
                  <div className={`hd-card ${isOut ? 'is-outbound' : 'is-inbound'}`}>
                    <div className="hd-card-head">
                      <span>
                        <span className="hd-author">{m.authorName}</span>{' '}
                        <span className="hd-meta">
                          {isOut ? `replied via ${m.via || 'Resend'}` : `· ${m.authorEmail}`}
                        </span>
                      </span>
                      <span className="hd-meta">{formatDate(m.createdAt)}</span>
                    </div>
                    {!isOut && idx === 0 && ticket.lastYouthnicNote && (
                      <div className="hd-prior-note">
                        <strong>Prior Youthnic reply:</strong> {ticket.lastYouthnicNote}
                      </div>
                    )}
                    <p className="hd-message-text">{m.body}</p>
                    {m.quoted && (
                      <details className="hd-quoted">
                        <summary>Show quoted email history</summary>
                        <pre>{m.quoted}</pre>
                      </details>
                    )}
                  </div>
                </div>
              )
            })
          )}
          {centerTab === 'COMMENTS' && comments.length === 0 && (
            <div className="hd-meta" style={{ padding: '24px 0', textAlign: 'center' }}>
              No internal comments yet. Use the Comment tab below to leave notes for dispatch, QC, or accounts teams.
            </div>
          )}
        </div>

        {/* Sticky Composer (Reply | Comment) */}
        <div className="hd-composer">
          <div className="hd-composer-tabs" role="group" aria-label="Composer mode">
            <button
              type="button"
              className={`hd-mode-btn ${composerMode === 'REPLY' ? 'is-active' : ''}`}
              aria-pressed={composerMode === 'REPLY'}
              onClick={() => setComposerMode('REPLY')}
            >
              <Icon name="mail" size={12} />
              <span>Reply</span>
            </button>
            <button
              type="button"
              className={`hd-mode-btn ${composerMode === 'COMMENT' ? 'is-active' : ''}`}
              aria-pressed={composerMode === 'COMMENT'}
              onClick={() => setComposerMode('COMMENT')}
            >
              <Icon name="message" size={12} />
              <span>Comment</span>
            </button>
          </div>

          {composerMode === 'REPLY' ? (
            <form onSubmit={onSendReply} style={{ display: 'grid', gap: '8px' }}>
              <input
                aria-label="Reply email subject"
                className="hd-composer-input"
                value={replySubject}
                onChange={(e) => setReplySubject(e.target.value)}
                placeholder="Subject"
              />
              <textarea
                aria-label="Reply message"
                className="hd-composer-textarea"
                value={replyText}
                onChange={(e) => setReplyText(e.target.value)}
                placeholder="Write a grounded reply from Youthnic <contact@youthnic.com>…"
              />
              <div className="hd-composer-foot">
                <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap', alignItems: 'center' }}>
                  <label className="hd-check">
                    <input
                      type="checkbox"
                      checked={learnPatternToggle}
                      onChange={(e) => setLearnPatternToggle(e.target.checked)}
                    />
                    <span>Learn (30d memory)</span>
                  </label>
                  <label className="hd-check">
                    <input
                      type="checkbox"
                      checked={markResolvedToggle}
                      onChange={(e) => setMarkResolvedToggle(e.target.checked)}
                    />
                    <span>Mark resolved</span>
                  </label>
                  <button
                    type="button"
                    className="button button-secondary"
                    style={{ height: '30px', padding: '0 10px', fontSize: '12px' }}
                    disabled={rebuildingDraft}
                    onClick={onRebuildDraft}
                  >
                    {rebuildingDraft ? 'Rebuilding…' : 'Rebuild draft from order'}
                  </button>
                </div>
                <button
                  type="submit"
                  className="button button-primary"
                  style={{ height: '34px', padding: '0 16px', fontSize: '12.5px' }}
                  disabled={sendingReply || !replyText.trim()}
                >
                  {sendingReply ? 'Sending…' : 'Send reply'}
                </button>
              </div>
            </form>
          ) : (
            <form onSubmit={handleCommentSubmit} style={{ display: 'grid', gap: '8px' }}>
              <textarea
                aria-label="Internal operator comment"
                className="hd-composer-textarea"
                style={{ minHeight: '86px' }}
                value={commentDraft}
                onChange={(e) => setCommentDraft(e.target.value)}
                placeholder="Add a private team note (e.g. asked Surat hub to prioritize -EX-FWD dispatch)…"
              />
              <div className="hd-composer-foot">
                <span className="hd-meta">Private note — never emailed to the customer.</span>
                <button
                  type="submit"
                  className="button button-primary"
                  style={{ height: '34px', padding: '0 16px', fontSize: '12.5px' }}
                  disabled={addingComment || !commentDraft.trim()}
                >
                  {addingComment ? 'Saving…' : 'Add comment'}
                </button>
              </div>
            </form>
          )}
        </div>
      </div>

      {/* ── Right Helpdesk Sidebar ── */}
      <aside className="hd-rail" aria-label="Ticket overview and order details">
        {/* Customer & SLA */}
        <section className="hd-rail-section">
          <div className="hd-customer-row">
            <div className="hd-avatar" aria-hidden="true">{initialsOf(ticket.fromName || ticket.fromEmail)}</div>
            <div style={{ minWidth: 0 }}>
              <div className="hd-customer-name">{ticket.fromName || ticket.fromEmail}</div>
              <div className="hd-customer-sub">#{ticket.id} via {ticket.channel || 'Email'} · {ticket.fromEmail}</div>
            </div>
          </div>

          {ticket.sla && (
            <div className="hd-sla-grid">
              <div className="hd-sla-row">
                <span className="hd-sla-label">First Response</span>
                <span className={`hd-sla-val ${ticket.sla.firstResponseState === 'FULFILLED' ? 'is-ok' : ticket.sla.firstResponseState === 'OVERDUE' ? 'is-overdue' : ''}`}>
                  {dueLabel(ticket.sla.firstResponseDueAt, ticket.sla.firstResponseState, ticket.sla.firstResponseDurationMinutes)}
                </span>
              </div>
              <div className="hd-sla-row">
                <span className="hd-sla-label">Resolution</span>
                <span className={`hd-sla-val ${ticket.sla.resolutionState === 'FULFILLED' ? 'is-ok' : ticket.sla.resolutionState === 'OVERDUE' ? 'is-overdue' : ''}`}>
                  {dueLabel(ticket.sla.resolutionDueAt, ticket.sla.resolutionState, ticket.sla.resolutionDurationMinutes)}
                </span>
              </div>
            </div>
          )}
        </section>

        {/* Muse LLM Issue Summary */}
        <section className="hd-rail-section">
          <div className="hd-stat-label" style={{ marginBottom: '6px', fontWeight: 600 }}>Muse LLM Issue Summary</div>
          <div className={`hd-summary-box ${exchangeAlert?.isCritical ? 'is-critical' : ''}`}>
            {exchangeAlert?.isCritical ? exchangeAlert.reason : ticket.issueSummary || ticket.flagReason || displaySubject}
          </div>
          {ticket.needsHuman && ticket.needsHumanReason && (
            <div className="hd-meta" style={{ marginTop: '6px', color: 'var(--tone-danger-fg)', fontWeight: 500 }}>
              HITL: {ticket.needsHumanReason}
            </div>
          )}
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
                <label className="hd-kv-label" htmlFor="hd-type">Ticket Type</label>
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
                    <button type="submit" className="button button-secondary" style={{ height: '28px', padding: '0 7px', fontSize: '11px' }}>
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
                      style={{ width: '74px', height: '22px', fontSize: '11px' }}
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

        {/* Order & Product Details */}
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
                  className="button button-secondary"
                  style={{ height: '26px', padding: '0 9px', fontSize: '11px' }}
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
                  <a href={trackingUrl} target="_blank" rel="noreferrer" className="mono" style={{ fontSize: '11.5px', color: 'var(--blue)' }}>
                    {courierName} · {awb}
                  </a>
                ) : (
                  <span style={{ fontSize: '11.5px', color: 'var(--muted)' }}>{courierName}</span>
                )}
              </div>
              {primaryReturn && (
                <div className="hd-order-line">
                  <span className="hd-kv-label">Return</span>
                  <span className="mono" style={{ fontSize: '11.5px' }}>
                    {primaryReturn.returnStatus}{primaryReturn.returnWaybillNumber ? ` · ${primaryReturn.returnWaybillNumber}` : ''}
                  </span>
                </div>
              )}
              {(order.refundRrn || primaryReturn?.refundRrn) && (
                <div className="hd-order-line">
                  <span className="hd-kv-label">Refund RRN</span>
                  <span className="mono" style={{ fontSize: '11.5px', color: 'var(--tone-success-fg)', fontWeight: 600 }}>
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
                <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginTop: '6px' }}>
                  {ticket.codPortalLink && (
                    <button
                      type="button"
                      className="button button-secondary"
                      style={{ height: '28px', padding: '0 9px', fontSize: '11.5px' }}
                      onClick={() => onCopyCodLink(ticket.codPortalLink!)}
                    >
                      Copy COD link
                    </button>
                  )}
                  <button
                    type="button"
                    className="button button-primary"
                    style={{ height: '28px', padding: '0 9px', fontSize: '11.5px' }}
                    disabled={sendingCodLink}
                    onClick={() => onSendCodLink(primaryReturn.id)}
                  >
                    {sendingCodLink ? 'Sending…' : 'Send COD form'}
                  </button>
                </div>
              )}
            </div>
          ) : (
            <p className="hd-meta" style={{ margin: 0 }}>
              No Shopify order matched yet. Enter an order # above (e.g. #26YOU6808) to link it to this master ticket.
            </p>
          ))}
        </section>

        {/* Recent Tickets for this Customer */}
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
