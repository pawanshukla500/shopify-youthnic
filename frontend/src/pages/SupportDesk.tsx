import { useState, useEffect, type FormEvent } from 'react'
import { useDebouncedValue } from '../hooks/useDebouncedValue'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { useNavigate, useSearchParams } from 'react-router-dom'
import {
  getSupportDiagnostics,
  getSupportGmailStatus,
  getSupportGmailOAuthUrl,
  syncSupportGmailNow,
  disconnectSupportGmail,
  getSupportAutomationConfig,
  updateSupportAutomationConfig,
  regenerateSupportDraft,
  retriageOpenSupportEmails,
  sendCodRefundFormLink,
  getSupportEmails,
  getSupportEmail,
  ingestInboundEmail,
  replySupportEmail,
  getCustomerSupportHistory,
  getKnowledgePatterns,
  analyzeConversationAgent,
  getCustomerAgentMemory,
  getMetaAgentConfig,
  updateMetaAgentConfig,
  apiError,
} from '../shared/api'
import { Icon, LoadingState, Modal, PageIntro, Panel, PanelHeading, useDocumentTitle, useToast } from '../components/UI'
import { GmailLogo } from '../components/GmailLogo'
import type { SupportAutomationConfig } from '../shared/types'
import { formatDate, formatMoney, carrierTrackingUrl, isVelocityCourier } from '../shared/lib'
import './SupportDesk.css'

type FilterTab = 'ALL' | 'HUMAN' | 'URGENT' | 'RETURNS' | 'REFUNDS' | 'DELAYS' | 'RESOLVED'
type DeskSection = 'INBOX' | 'AUTOMATION' | 'GMAIL' | 'KNOWLEDGE'

const DEFAULT_AUTOMATION: SupportAutomationConfig = {
  shopifyOnlyFilter: true,
  skipNewsletters: true,
  autoReplyOrderStatus: false,
  autoReplyTransitDelay: false,
  autoReplyRefundStatus: false,
  autoFlagUrgentDamage: true,
  minConfidence: 0.9,
}

function matchSourceLabel(matchedBy?: 'ORDER_NUMBER' | 'CUSTOMER_EMAIL' | 'THREAD' | 'KEYWORD'): string | null {
  if (matchedBy === 'ORDER_NUMBER') return 'Order #'
  if (matchedBy === 'CUSTOMER_EMAIL') return 'Customer email'
  if (matchedBy === 'THREAD') return 'Thread reply'
  if (matchedBy === 'KEYWORD') return 'Keyword'
  return null
}

function categoryLabel(cat: string): string {
  return cat
    .toLowerCase()
    .split('_')
    .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : ''))
    .join(' ')
}

export function SupportDesk() {
  useDocumentTitle('Support & Returns Desk')
  const toast = useToast()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const [searchParams, setSearchParams] = useSearchParams()

  const tabParam = searchParams.get('tab')
  const initialSection: DeskSection =
    tabParam === 'gmail'
      ? 'GMAIL'
      : tabParam === 'automation'
        ? 'AUTOMATION'
        : tabParam === 'knowledge'
          ? 'KNOWLEDGE'
          : 'INBOX'

  const [deskSection, setDeskSection] = useState<DeskSection>(initialSection)
  const [gmailHint, setGmailHint] = useState('contact@youthnic.com')
  const [isConnectingGmail, setIsConnectingGmail] = useState(false)
  const ticketParam = searchParams.get('ticket')
  const filterParam = searchParams.get('filter')
  const [activeTab, setActiveTab] = useState<FilterTab>(filterParam === 'HUMAN' ? 'HUMAN' : 'ALL')
  const [searchQuery, setSearchQuery] = useState(searchParams.get('search') || '')
  const debouncedSearch = useDebouncedValue(searchQuery, 400)
  const [selectedTicketId, setSelectedTicketId] = useState<number | null>(() => {
    const n = Number(ticketParam)
    return Number.isFinite(n) && n > 0 ? n : null
  })

  useEffect(() => {
    const nextTicket = Number(searchParams.get('ticket'))
    if (Number.isFinite(nextTicket) && nextTicket > 0) {
      setDeskSection('INBOX')
      setSelectedTicketId(nextTicket)
    }
    if (searchParams.get('filter') === 'HUMAN') {
      setDeskSection('INBOX')
      setActiveTab('HUMAN')
    }
  }, [searchParams])

  // Reply composer
  const [replyText, setReplyText] = useState('')
  const [replySubject, setReplySubject] = useState('')
  const senderEmail = 'contact@youthnic.com'
  const [learnPatternToggle, setLearnPatternToggle] = useState(true)
  const [markResolvedToggle, setMarkResolvedToggle] = useState(false)

  // Automation form state
  const [automationDraft, setAutomationDraft] = useState<SupportAutomationConfig>(DEFAULT_AUTOMATION)

  // Simulate modal
  const [isSimulateModalOpen, setIsSimulateModalOpen] = useState(false)
  const [simFromEmail, setSimFromEmail] = useState('')
  const [simFromName, setSimFromName] = useState('')
  const [simOrderNumber, setSimOrderNumber] = useState('')
  const [simSubject, setSimSubject] = useState('')
  const [simBody, setSimBody] = useState('')

  // Customer timeline drawer & Meta LLM modal
  const [showHistoryDrawer, setShowHistoryDrawer] = useState(false)
  const [isMetaModalOpen, setIsMetaModalOpen] = useState(false)
  const [metaApiKeyInput, setMetaApiKeyInput] = useState('')
  const [metaModelInput, setMetaModelInput] = useState('muse-spark-1.3-contributor')
  const [isTestingMeta, setIsTestingMeta] = useState(false)
  const [isReanalyzing, setIsReanalyzing] = useState(false)

  const diagnosticsQuery = useQuery({
    queryKey: ['support-diagnostics'],
    queryFn: getSupportDiagnostics,
    refetchInterval: 30_000,
  })

  const gmailStatusQuery = useQuery({
    queryKey: ['support-gmail-status'],
    queryFn: getSupportGmailStatus,
    refetchInterval: 30_000,
  })

  const automationQuery = useQuery({
    queryKey: ['support-automation'],
    queryFn: getSupportAutomationConfig,
    staleTime: 30_000,
  })

  useEffect(() => {
    if (automationQuery.data?.config) {
      setAutomationDraft(automationQuery.data.config)
    }
  }, [automationQuery.data?.config])

  useEffect(() => {
    const gmailParam = searchParams.get('gmail')
    if (!gmailParam) return
    if (gmailParam === 'connected') {
      const email = searchParams.get('email') || 'Gmail'
      toast.toast('success', `Connected ${email} for read-only Shopify mail sync.`)
      setDeskSection('GMAIL')
      queryClient.invalidateQueries({ queryKey: ['support-gmail-status'] })
      queryClient.invalidateQueries({ queryKey: ['support-diagnostics'] })
    } else if (gmailParam === 'error') {
      toast.toast('error', `Gmail connect failed: ${searchParams.get('reason') || 'OAuth failed'}`)
      setDeskSection('GMAIL')
    }
    const next = new URLSearchParams(searchParams)
    next.delete('gmail')
    next.delete('email')
    next.delete('reason')
    setSearchParams(next, { replace: true })
  }, [searchParams, setSearchParams, queryClient, toast])

  const gmailSyncMutation = useMutation({
    mutationFn: (lookbackDays?: number) => syncSupportGmailNow(lookbackDays),
    onSuccess: (res, lookbackDays) => {
      const filtered = res.filteredNonShopify ?? 0
      const auto = res.autoReplied ?? 0
      if (res.initialized) {
        toast.toast('success', 'Gmail sync started. Use "Scan last 7 days" or "30 days" to import recent Shopify mail.')
      } else if (res.success) {
        const scope = lookbackDays ? `Last ${lookbackDays}d scan` : 'Gmail sync'
        toast.toast(
          'success',
          `${scope}: ${res.ingested} Shopify ticket(s), ${filtered} non-Shopify filtered, ${res.skipped} skipped${auto ? `, ${auto} auto-replied` : ''}.`
        )
      } else {
        toast.toast('error', `Gmail sync issue: ${res.errors[0] || 'Check connection'}`)
      }
      queryClient.invalidateQueries({ queryKey: ['support-gmail-status'] })
      queryClient.invalidateQueries({ queryKey: ['support-emails'] })
    },
    onError: (err) => toast.toast('error', `Gmail sync failed: ${apiError(err)}`),
  })

  const gmailDisconnectMutation = useMutation({
    mutationFn: disconnectSupportGmail,
    onSuccess: (res) => {
      if (res.disconnected) {
        toast.toast('success', 'Gmail disconnected and OAuth token revoked.')
      } else {
        toast.toast('error', res.note || 'Could not disconnect server-configured token.')
      }
      queryClient.invalidateQueries({ queryKey: ['support-gmail-status'] })
      queryClient.invalidateQueries({ queryKey: ['support-diagnostics'] })
    },
    onError: (err) => toast.toast('error', `Disconnect failed: ${apiError(err)}`),
  })

  const automationSaveMutation = useMutation({
    mutationFn: updateSupportAutomationConfig,
    onSuccess: (res) => {
      setAutomationDraft(res.config)
      toast.toast('success', 'Support filter and automation rules saved.')
      queryClient.invalidateQueries({ queryKey: ['support-automation'] })
    },
    onError: (err) => toast.toast('error', `Could not save rules: ${apiError(err)}`),
  })

  const draftMutation = useMutation({
    mutationFn: regenerateSupportDraft,
    onSuccess: (res) => {
      setReplyText(res.draft)
      toast.toast('success', 'Draft rebuilt from live order, courier, and refund records.')
      queryClient.invalidateQueries({ queryKey: ['support-email', selectedTicketId] })
    },
    onError: (err) => toast.toast('error', `Could not rebuild draft: ${apiError(err)}`),
  })

  const retriageMutation = useMutation({
    mutationFn: retriageOpenSupportEmails,
    onSuccess: (res) => {
      toast.toast(
        'success',
        `Updated ${res.updated} open ticket(s): ${res.refundDetected} refund status, ${res.exchangeCritical} critical exchange.`
      )
      queryClient.invalidateQueries({ queryKey: ['support-emails'] })
      queryClient.invalidateQueries({ queryKey: ['support-email', selectedTicketId] })
    },
    onError: (err) => toast.toast('error', `Could not re-triage tickets: ${apiError(err)}`),
  })

  const codFormMutation = useMutation({
    mutationFn: ({ ticketId, returnId }: { ticketId: number; returnId?: number }) =>
      sendCodRefundFormLink(ticketId, returnId),
    onSuccess: (res) => {
      if (res.alreadyShared) {
        toast.toast('success', `Customer already submitted payout details: ${res.masked || 'on file'}.`)
      } else {
        toast.toast('success', 'Secure UPI / bank refund form sent via WhatsApp and Email.')
      }
      queryClient.invalidateQueries({ queryKey: ['support-email', selectedTicketId] })
      queryClient.invalidateQueries({ queryKey: ['support-emails'] })
    },
    onError: (err) => toast.toast('error', `Could not send COD refund form: ${apiError(err)}`),
  })

  const handleConnectGmail = async () => {
    try {
      setIsConnectingGmail(true)
      const { authUrl } = await getSupportGmailOAuthUrl(gmailHint.trim() || undefined)
      window.location.href = authUrl
    } catch (err) {
      setIsConnectingGmail(false)
      toast.toast('error', `Could not start Gmail OAuth: ${apiError(err)}`)
    }
  }

  const emailsQuery = useQuery({
    queryKey: ['support-emails', activeTab, debouncedSearch],
    queryFn: () => {
      let urgency: string | undefined
      let category: string | undefined
      let status: string | undefined
      if (activeTab === 'URGENT') urgency = 'URGENT'
      else if (activeTab === 'RETURNS') category = 'RETURN_REQUEST'
      else if (activeTab === 'REFUNDS') category = 'REFUND_STATUS'
      else if (activeTab === 'DELAYS') category = 'TRANSIT_DELAY'
      else if (activeTab === 'RESOLVED') status = 'RESOLVED'
      return getSupportEmails({ urgency, category, status, search: debouncedSearch || undefined })
    },
    refetchInterval: 30_000,
  })

  const selectedEmailQuery = useQuery({
    queryKey: ['support-email', selectedTicketId],
    queryFn: () => (selectedTicketId ? getSupportEmail(selectedTicketId) : null),
    enabled: Boolean(selectedTicketId),
  })

  const patternsQuery = useQuery({
    queryKey: ['knowledge-patterns'],
    queryFn: getKnowledgePatterns,
    staleTime: 30_000,
  })

  const customerHistoryQuery = useQuery({
    queryKey: ['customer-history', selectedEmailQuery.data?.email?.fromEmail],
    queryFn: () =>
      selectedEmailQuery.data?.email?.fromEmail
        ? getCustomerSupportHistory(selectedEmailQuery.data.email.fromEmail)
        : null,
    enabled: Boolean(selectedEmailQuery.data?.email?.fromEmail),
  })

  const agentMemoryQuery = useQuery({
    queryKey: ['agent-memory', selectedEmailQuery.data?.email?.fromEmail],
    queryFn: () =>
      selectedEmailQuery.data?.email?.fromEmail
        ? getCustomerAgentMemory(selectedEmailQuery.data.email.fromEmail)
        : null,
    enabled: Boolean(selectedEmailQuery.data?.email?.fromEmail),
    refetchInterval: 20_000,
  })

  const metaConfigQuery = useQuery({
    queryKey: ['meta-llm-config'],
    queryFn: getMetaAgentConfig,
  })

  const rawTickets = emailsQuery.data?.emails || []
  const tickets = activeTab === 'HUMAN' ? rawTickets.filter((t) => t.needsHuman) : rawTickets
  const activeTicket =
    selectedEmailQuery.data?.email ||
    (tickets.length > 0 && selectedTicketId === null
      ? tickets[0]
      : tickets.find((t) => t.id === selectedTicketId))

  useEffect(() => {
    if (!activeTicket) return
    if (selectedTicketId !== activeTicket.id) {
      setSelectedTicketId(activeTicket.id)
    }
    setReplySubject(`Re: ${activeTicket.subject}`)
    setReplyText(activeTicket.replyText || activeTicket.suggestedReply || '')
  }, [activeTicket?.id])

  const replyMutation = useMutation({
    mutationFn: (variables: {
      id: number
      replyText: string
      customSubject?: string
      fromEmail?: string
      resolved: boolean
      learnPattern: boolean
    }) =>
      replySupportEmail(variables.id, {
        replyText: variables.replyText,
        customSubject: variables.customSubject,
        fromEmail: variables.fromEmail,
        resolved: variables.resolved,
        learnPattern: variables.learnPattern,
      }),
    onSuccess: (data) => {
      toast.toast('success', `Reply sent from Youthnic <${senderEmail}> to ${data.ticket.fromEmail}.`)
      queryClient.invalidateQueries({ queryKey: ['support-emails'] })
      queryClient.invalidateQueries({ queryKey: ['support-email', selectedTicketId] })
      queryClient.invalidateQueries({ queryKey: ['support-needs-attention'] })
      queryClient.invalidateQueries({ queryKey: ['order-activity'] })
      queryClient.invalidateQueries({ queryKey: ['customer-history'] })
      queryClient.invalidateQueries({ queryKey: ['knowledge-patterns'] })
      queryClient.invalidateQueries({ queryKey: ['orders'] })
    },
    onError: (err) => toast.toast('error', `Failed to send reply: ${apiError(err)}`),
  })

  const simulateMutation = useMutation({
    mutationFn: ingestInboundEmail,
    onSuccess: (data) => {
      toast.toast('success', `Simulated inquiry triaged as ${data.ticket.urgency} (${categoryLabel(data.ticket.category)}).`)
      setIsSimulateModalOpen(false)
      setSelectedTicketId(data.ticket.id)
      queryClient.invalidateQueries({ queryKey: ['support-emails'] })
      queryClient.invalidateQueries({ queryKey: ['orders'] })
      queryClient.invalidateQueries({ queryKey: ['agent-memory'] })
    },
    onError: (err) => toast.toast('error', `Simulation failed: ${apiError(err)}`),
  })

  const handleUpdateMetaConfig = async (e: FormEvent) => {
    e.preventDefault()
    try {
      setIsTestingMeta(true)
      await updateMetaAgentConfig({
        apiKey: metaApiKeyInput || undefined,
        model: metaModelInput,
      })
      toast.toast('success', 'Meta Model API configuration updated.')
      queryClient.invalidateQueries({ queryKey: ['meta-llm-config'] })
      queryClient.invalidateQueries({ queryKey: ['support-diagnostics'] })
      setIsMetaModalOpen(false)
    } catch (err: any) {
      toast.toast('error', `Failed to update config: ${apiError(err)}`)
    } finally {
      setIsTestingMeta(false)
    }
  }

  const handleReanalyzeWithMetaLlm = async () => {
    if (!activeTicket) return
    try {
      setIsReanalyzing(true)
      const result = await analyzeConversationAgent({
        customerIdentifier: activeTicket.fromEmail,
        text: activeTicket.bodyText || '',
        subject: activeTicket.subject,
        channel: 'EMAIL',
        orderNumberHint: activeTicket.shopifyOrderName || undefined,
        autoExecuteActions: true,
      })
      toast.toast(
        'success',
        `Re-analyzed (${result.analysis.modelUsed}): ${categoryLabel(result.analysis.intent)}.`
      )
      if (result.analysis.draftReply) {
        setReplyText(result.analysis.draftReply)
      }
      queryClient.invalidateQueries({ queryKey: ['support-emails'] })
      queryClient.invalidateQueries({ queryKey: ['support-email', activeTicket.id] })
      queryClient.invalidateQueries({ queryKey: ['agent-memory', activeTicket.fromEmail] })
      queryClient.invalidateQueries({ queryKey: ['customer-history', activeTicket.fromEmail] })
      queryClient.invalidateQueries({ queryKey: ['orders'] })
    } catch (err: any) {
      toast.toast('error', `Agent analysis failed: ${apiError(err)}`)
    } finally {
      setIsReanalyzing(false)
    }
  }

  const diag = diagnosticsQuery.data
  const gmailStatus = gmailStatusQuery.data || diag?.supportGmail
  const lastSummary = gmailStatus?.lastSyncSummary
  const redirectUri = gmailStatus?.redirectUri || `${window.location.origin}/api/support/gmail/oauth/callback`
  const latestReturn = activeTicket?.order?.returns?.[0]
  const isOrderRefunded = String(activeTicket?.order?.status || '').toUpperCase() === 'REFUNDED'
  const codReturn = !isOrderRefunded
    ? activeTicket?.order?.returns?.find(
        (r) =>
          !r.isExchange &&
          r.returnStatus !== 'CANCELLED' &&
          r.returnStatus !== 'REFUNDED' &&
          r.refundStatus !== 'PROCESSED'
      )
    : undefined
  const isCodTicketOrder = /cod|cash/i.test(String(activeTicket?.order?.paymentMethod || ''))
  const codShared = codReturn?.refundDetails && !codReturn.refundDetails.purgedAt ? codReturn.refundDetails : null
  const exchangeAlert = activeTicket?.aiAnalysis?.exchangeAlert
  const relatedOrders = activeTicket?.aiAnalysis?.relatedOrders || []
  const activeShipment = activeTicket?.order?.shipment
  const activeIsVelocity = isVelocityCourier(activeShipment?.courier, undefined, activeShipment?.waybillNumber)
  const activeCourierName = activeIsVelocity ? 'Velocity' : activeShipment?.courier || 'Delhivery'
  const activeRefundRrn = latestReturn?.refundRrn || activeTicket?.order?.refundRrn
  const activeRefundArn = latestReturn?.refundArn || activeTicket?.order?.refundArn
  const activeMatchLabel = matchSourceLabel(activeTicket?.aiAnalysis?.matchedBy)
  const isThreaded = Boolean(activeTicket?.aiAnalysis?.rfcMessageId)
  const savedAutomation = automationQuery.data?.config ?? DEFAULT_AUTOMATION
  const activeAutoReplyCount =
    Number(savedAutomation.autoReplyOrderStatus) +
    Number(savedAutomation.autoReplyTransitDelay) +
    Number(savedAutomation.autoReplyRefundStatus)

  return (
    <div className="support-page">
      {/* Header row */}
      <div className="support-header">
        <PageIntro
          eyebrow="Support & returns"
          title="Shopify Customer Mail Desk"
          description="Only Shopify order, tracking, return, and refund inquiries are pulled from your connected inbox and replied from contact@youthnic.com."
        />

        <div className="support-header-actions">
          <button
            type="button"
            className={`support-gmail-pill ${gmailStatus?.configured ? 'is-connected' : ''}`}
            onClick={() => setDeskSection('GMAIL')}
            title={gmailStatus?.configured ? `Connected: ${gmailStatus.connectedEmail}` : 'Connect support Gmail inbox'}
          >
            <GmailLogo size={15} />
            <span>{gmailStatus?.configured ? gmailStatus.connectedEmail || 'Gmail connected' : 'Connect Gmail'}</span>
          </button>

          {gmailStatus?.configured && (
            <button
              type="button"
              className="button button-secondary"
              disabled={gmailSyncMutation.isPending}
              onClick={() => gmailSyncMutation.mutate(undefined)}
            >
              <Icon name="refresh" size={14} />
              <span>{gmailSyncMutation.isPending ? 'Syncing…' : 'Sync Gmail'}</span>
            </button>
          )}

          <button
            type="button"
            className="button button-secondary"
            onClick={() => setIsSimulateModalOpen(true)}
          >
            <Icon name="plus" size={14} />
            <span>Simulate inquiry</span>
          </button>
        </div>
      </div>

      {/* Quiet service health strip */}
      <div className="support-health-strip" role="group" aria-label="Connected service status">
        <span className="support-health-item" title={diag?.delhivery?.message}>
          <span className="status-dot" style={{ background: diag?.delhivery?.status === 'ok' ? 'var(--tone-success-fg)' : 'var(--tone-danger-fg)' }} />
          Delhivery {diag?.delhivery?.status === 'ok' ? `${diag.delhivery.latencyMs}ms` : 'offline'}
        </span>
        <span className="support-health-item" title={diag?.kwikengage?.message || diag?.whatsapp?.message}>
          <span className="status-dot" style={{ background: (diag?.kwikengage?.status === 'ok' || diag?.whatsapp?.status === 'ok') ? 'var(--tone-success-fg)' : 'var(--tone-warning-fg)' }} />
          KwikEngage {(diag?.kwikengage?.status === 'ok' || diag?.whatsapp?.status === 'ok') ? 'connected' : 'check'}
        </span>
        <span className="support-health-item" title="Outbound sender via Resend">
          <span className="status-dot" style={{ background: 'var(--tone-info-fg)' }} />
          Sender contact@youthnic.com
        </span>
        <span className="support-health-item" title="Auto-reply rules status">
          <span className="status-dot" style={{ background: activeAutoReplyCount > 0 ? 'var(--tone-warning-fg)' : 'var(--muted)' }} />
          {activeAutoReplyCount > 0 ? `${activeAutoReplyCount} auto-reply rule(s) active` : 'Draft-first mode (safe)'}
        </span>
        <button
          type="button"
          className="support-health-item is-action"
          onClick={() => setIsMetaModalOpen(true)}
          title="Configure Meta Model API key"
        >
          <Icon name="settings" size={12} />
          <span>Meta LLM</span>
        </button>
      </div>

      {/* Metric summary */}
      <div className="support-kpi-grid">
        <div className="support-kpi">
          <div className="support-kpi-label">Open tickets</div>
          <div className="support-kpi-value">{emailsQuery.data?.openCount ?? 0}</div>
          <div className="support-kpi-sub">Awaiting team reply</div>
        </div>
        <div className="support-kpi">
          <div className="support-kpi-label">Needs human review</div>
          <div className="support-kpi-value" style={{ color: (emailsQuery.data?.humanQueueCount ?? emailsQuery.data?.urgentCount ?? 0) > 0 ? 'var(--tone-danger-fg)' : 'var(--ink)' }}>
            {emailsQuery.data?.humanQueueCount ?? emailsQuery.data?.urgentCount ?? 0}
          </div>
          <div className="support-kpi-sub">Highlighted in daily pop-up</div>
        </div>
        <div className="support-kpi">
          <div className="support-kpi-label">LLM auto-handled</div>
          <div className="support-kpi-value" style={{ color: 'var(--tone-success-fg)' }}>
            {emailsQuery.data?.llmHandledCount ?? 0}
          </div>
          <div className="support-kpi-sub">Resolved without manual reply</div>
        </div>
        <div className="support-kpi">
          <div className="support-kpi-label">Resolved / replied</div>
          <div className="support-kpi-value">{emailsQuery.data?.resolvedCount ?? 0}</div>
          <div className="support-kpi-sub">Mapped to Order Trail CRM</div>
        </div>
      </div>

      {/* Section tabs with keyboard navigation */}
      <div
        className="segmented-tabs-container"
        role="tablist"
        aria-label="Support Desk sections"
        style={{ marginBottom: '16px' }}
        onKeyDown={(e) => {
          const order: DeskSection[] = ['INBOX', 'AUTOMATION', 'GMAIL', 'KNOWLEDGE']
          const tabIds: Record<DeskSection, string> = {
            INBOX: 'support-tab-inbox',
            AUTOMATION: 'support-tab-automation',
            GMAIL: 'support-tab-gmail',
            KNOWLEDGE: 'support-tab-knowledge',
          }
          const idx = order.indexOf(deskSection)
          let next: DeskSection | null = null
          if (e.key === 'ArrowRight') next = order[(idx + 1) % order.length]
          else if (e.key === 'ArrowLeft') next = order[(idx - 1 + order.length) % order.length]
          else if (e.key === 'Home') next = order[0]
          else if (e.key === 'End') next = order[order.length - 1]
          if (next) {
            e.preventDefault()
            setDeskSection(next)
            document.getElementById(tabIds[next])?.focus()
          }
        }}
      >
        <button
          id="support-tab-inbox"
          type="button"
          role="tab"
          aria-selected={deskSection === 'INBOX'}
          aria-controls="support-panel-inbox"
          tabIndex={deskSection === 'INBOX' ? 0 : -1}
          className={`tab-trigger-21st ${deskSection === 'INBOX' ? 'active' : ''}`}
          onClick={() => setDeskSection('INBOX')}
        >
          <Icon name="mail" size={14} /> Inbox &amp; tickets <span className="tab-badge">{emailsQuery.data?.total ?? 0}</span>
        </button>
        <button
          id="support-tab-automation"
          type="button"
          role="tab"
          aria-selected={deskSection === 'AUTOMATION'}
          aria-controls="support-panel-automation"
          tabIndex={deskSection === 'AUTOMATION' ? 0 : -1}
          className={`tab-trigger-21st ${deskSection === 'AUTOMATION' ? 'active' : ''}`}
          onClick={() => setDeskSection('AUTOMATION')}
        >
          <Icon name="shield" size={14} /> Automation &amp; rules
          <span className="tab-badge">{activeAutoReplyCount > 0 ? `${activeAutoReplyCount} on` : 'Draft-first'}</span>
        </button>
        <button
          id="support-tab-gmail"
          type="button"
          role="tab"
          aria-selected={deskSection === 'GMAIL'}
          aria-controls="support-panel-gmail"
          tabIndex={deskSection === 'GMAIL' ? 0 : -1}
          className={`tab-trigger-21st ${deskSection === 'GMAIL' ? 'active' : ''}`}
          onClick={() => setDeskSection('GMAIL')}
          style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}
        >
          <GmailLogo size={14} /> Gmail connection
          <span
            className="tab-badge"
            style={
              gmailStatus?.configured
                ? { background: 'var(--tone-success-bg)', color: 'var(--tone-success-fg)' }
                : undefined
            }
          >
            {gmailStatus?.configured ? 'Connected' : 'Off'}
          </span>
        </button>
        <button
          id="support-tab-knowledge"
          type="button"
          role="tab"
          aria-selected={deskSection === 'KNOWLEDGE'}
          aria-controls="support-panel-knowledge"
          tabIndex={deskSection === 'KNOWLEDGE' ? 0 : -1}
          className={`tab-trigger-21st ${deskSection === 'KNOWLEDGE' ? 'active' : ''}`}
          onClick={() => setDeskSection('KNOWLEDGE')}
        >
          <Icon name="zap" size={14} /> Knowledge base <span className="tab-badge">{patternsQuery.data?.patterns?.length ?? 0}</span>
        </button>
      </div>

      {/* ─── Automation & Rules Tab ───────────────────────────── */}
      {deskSection === 'AUTOMATION' && (
        <div id="support-panel-automation" role="tabpanel" aria-labelledby="support-tab-automation" style={{ display: 'grid', gap: '16px', maxWidth: '960px' }}>
          <Panel style={{ padding: '20px 24px' }}>
            <PanelHeading
              eyebrow="Filtering & safety"
              title="Shopify-only mail filter and auto-reply rules"
              action={
                <button
                  type="button"
                  className="button button-primary"
                  disabled={automationSaveMutation.isPending}
                  onClick={() => automationSaveMutation.mutate(automationDraft)}
                >
                  {automationSaveMutation.isPending ? 'Saving…' : 'Save rules'}
                </button>
              }
            />
            <p style={{ margin: '6px 0 12px', fontSize: '13px', color: 'var(--muted)' }}>
              Auto-reply rules start turned off (draft-first). Even when enabled, Youthnic never auto-replies to frustrated, urgent, damaged, return, exchange, cancellation, or keyword-only tickets, and caps replies at 1 per order per 24 hours.
            </p>

            <div>
              <label className="support-rule-row" htmlFor="rule-shopify-only" style={{ cursor: 'pointer' }}>
                <div>
                  <div style={{ fontSize: '13.5px', fontWeight: 600, color: 'var(--ink)' }}>Shopify-only filter</div>
                  <div style={{ fontSize: '12.5px', color: 'var(--muted)' }}>
                    Accept mail only when it matches a Shopify order number, customer order email, or order/return query keywords.
                  </div>
                </div>
                <input
                  id="rule-shopify-only"
                  type="checkbox"
                  checked={automationDraft.shopifyOnlyFilter}
                  onChange={(e) => setAutomationDraft((prev) => ({ ...prev, shopifyOnlyFilter: e.target.checked }))}
                />
              </label>

              <label className="support-rule-row" htmlFor="rule-skip-newsletters" style={{ cursor: 'pointer' }}>
                <div>
                  <div style={{ fontSize: '13.5px', fontWeight: 600, color: 'var(--ink)' }}>Skip newsletters, OTPs, and bulk mail</div>
                  <div style={{ fontSize: '12.5px', color: 'var(--muted)' }}>
                    Rejects mailing lists, auto-replies, noreply senders, and vendor domains (Easebuzz, PhonePe, GitHub, marketplaces, etc.) before calling AI.
                  </div>
                </div>
                <input
                  id="rule-skip-newsletters"
                  type="checkbox"
                  checked={automationDraft.skipNewsletters}
                  onChange={(e) => setAutomationDraft((prev) => ({ ...prev, skipNewsletters: e.target.checked }))}
                />
              </label>

              <label className="support-rule-row" htmlFor="rule-auto-flag" style={{ cursor: 'pointer' }}>
                <div>
                  <div style={{ fontSize: '13.5px', fontWeight: 600, color: 'var(--ink)' }}>Auto-flag urgent damage and disputes</div>
                  <div style={{ fontSize: '12.5px', color: 'var(--muted)' }}>
                    Highlights torn, defective, wrong-item, or fake-attempt courier complaints on the linked order.
                  </div>
                </div>
                <input
                  id="rule-auto-flag"
                  type="checkbox"
                  checked={automationDraft.autoFlagUrgentDamage}
                  onChange={(e) => setAutomationDraft((prev) => ({ ...prev, autoFlagUrgentDamage: e.target.checked }))}
                />
              </label>

              <label className="support-rule-row" htmlFor="rule-auto-order-status" style={{ cursor: 'pointer' }}>
                <div>
                  <div style={{ fontSize: '13.5px', fontWeight: 600, color: 'var(--ink)' }}>
                    Auto-reply: order status queries
                  </div>
                  <div style={{ fontSize: '12.5px', color: 'var(--muted)' }}>
                    Sends verified live status, Velocity or Delhivery courier name, AWB, and tracking link via threaded reply.
                  </div>
                </div>
                <input
                  id="rule-auto-order-status"
                  type="checkbox"
                  checked={automationDraft.autoReplyOrderStatus}
                  onChange={(e) => setAutomationDraft((prev) => ({ ...prev, autoReplyOrderStatus: e.target.checked }))}
                />
              </label>

              <label className="support-rule-row" htmlFor="rule-auto-transit-delay" style={{ cursor: 'pointer' }}>
                <div>
                  <div style={{ fontSize: '13.5px', fontWeight: 600, color: 'var(--ink)' }}>
                    Auto-reply: transit delay updates
                  </div>
                  <div style={{ fontSize: '12.5px', color: 'var(--muted)' }}>
                    Sends the latest hub scan and live tracking link for neutral delay questions with a verified order.
                  </div>
                </div>
                <input
                  id="rule-auto-transit-delay"
                  type="checkbox"
                  checked={automationDraft.autoReplyTransitDelay}
                  onChange={(e) => setAutomationDraft((prev) => ({ ...prev, autoReplyTransitDelay: e.target.checked }))}
                />
              </label>

              <label className="support-rule-row" htmlFor="rule-auto-refund-status" style={{ cursor: 'pointer' }}>
                <div>
                  <div style={{ fontSize: '13.5px', fontWeight: 600, color: 'var(--ink)' }}>
                    Auto-reply: refund status with RRN / ARN
                  </div>
                  <div style={{ fontSize: '12.5px', color: 'var(--muted)' }}>
                    Shares the bank RRN/ARN, refund amount, and standard credit timelines when already processed.
                  </div>
                </div>
                <input
                  id="rule-auto-refund-status"
                  type="checkbox"
                  checked={automationDraft.autoReplyRefundStatus}
                  onChange={(e) => setAutomationDraft((prev) => ({ ...prev, autoReplyRefundStatus: e.target.checked }))}
                />
              </label>

              <div className="support-rule-row">
                <div>
                  <label htmlFor="rule-min-confidence" style={{ fontSize: '13.5px', fontWeight: 600, color: 'var(--ink)', display: 'block' }}>
                    Minimum AI confidence for auto-reply
                  </label>
                  <div style={{ fontSize: '12.5px', color: 'var(--muted)' }}>
                    Tickets below this score stay in the queue for human review.
                  </div>
                </div>
                <select
                  id="rule-min-confidence"
                  value={String(automationDraft.minConfidence)}
                  onChange={(e) => setAutomationDraft((prev) => ({ ...prev, minConfidence: Number(e.target.value) }))}
                  style={{ minWidth: '110px', height: '36px', borderRadius: 'var(--radius-md)', border: '1px solid var(--line)', background: 'var(--panel)', color: 'var(--ink)', padding: '0 10px' }}
                >
                  <option value="0.8">80%</option>
                  <option value="0.85">85%</option>
                  <option value="0.9">90%</option>
                  <option value="0.95">95%</option>
                  <option value="0.98">98%</option>
                </select>
              </div>
            </div>
          </Panel>

          <div className="support-playbook-grid">
            <Panel style={{ padding: '18px 20px' }}>
              <PanelHeading eyebrow="Recommended playbook" title="Safe to automate later" />
              <ul style={{ margin: '10px 0 0', paddingLeft: '18px', fontSize: '13px', color: 'var(--ink-secondary)', lineHeight: 1.7 }}>
                <li>“Where is my order?” with a matched order number and active Velocity/Delhivery AWB.</li>
                <li>Standard transit updates sharing the latest hub scan and live tracking page.</li>
                <li>Refund confirmation sharing already-credited RRN/ARN and credit timelines.</li>
                <li>Backfills stay draft-only so historical threads never receive surprise auto-emails.</li>
              </ul>
            </Panel>
            <Panel style={{ padding: '18px 20px' }}>
              <PanelHeading eyebrow="Guardrails" title="Always keep human-reviewed" />
              <ul style={{ margin: '10px 0 0', paddingLeft: '18px', fontSize: '13px', color: 'var(--ink-secondary)', lineHeight: 1.7 }}>
                <li>Damaged, torn, stained, missing, or wrong-item claims (request photos first).</li>
                <li>Return approvals, size exchanges, cancellations, and manual COD bank payouts.</li>
                <li>Courier fake-attempt disputes and frustrated or urgent escalations.</li>
                <li>Any email matched only by keyword without a verified order in OMS.</li>
              </ul>
            </Panel>
          </div>
        </div>
      )}

      {/* ─── Gmail Connection Tab ─────────────────────────────── */}
      {deskSection === 'GMAIL' && (
        <div id="support-panel-gmail" role="tabpanel" aria-labelledby="support-tab-gmail">
          <Panel style={{ padding: '24px', maxWidth: '840px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '14px', marginBottom: '20px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '14px' }}>
                <div style={{ width: '44px', height: '44px', borderRadius: 'var(--radius-md)', border: '1px solid var(--line)', background: 'var(--panel)', display: 'grid', placeItems: 'center' }}>
                  <GmailLogo size={24} />
                </div>
                <div>
                  <h3 style={{ margin: 0, fontSize: '16px', fontWeight: 700, color: 'var(--ink)' }}>
                    Support Gmail connection
                  </h3>
                  <p style={{ margin: '2px 0 0', fontSize: '12.5px', color: 'var(--muted)' }}>
                    Read-only sync (<code>gmail.readonly</code>). Outbound replies send threaded via Resend from <code>Youthnic &lt;contact@youthnic.com&gt;</code>.
                  </p>
                </div>
              </div>
              <span className={`tone-chip ${gmailStatus?.configured ? 'tone-chip--success' : 'tone-chip--warning'}`}>
                <span className="status-dot" />
                <span>{gmailStatus?.configured ? 'Connected' : 'Not connected'}</span>
              </span>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '12px', marginBottom: '18px' }}>
              <div className="support-kpi" style={{ padding: '12px 14px' }}>
                <div className="support-fact-label">Connected mailbox</div>
                <div className="support-fact-value">{gmailStatus?.connectedEmail || 'None connected'}</div>
              </div>
              <div className="support-kpi" style={{ padding: '12px 14px' }}>
                <div className="support-fact-label">Sync cadence</div>
                <div className="support-fact-value">Every 5 min (IST)</div>
              </div>
              <div className="support-kpi" style={{ padding: '12px 14px' }}>
                <div className="support-fact-label">Watermark</div>
                <div className="support-fact-value">
                  {gmailStatus?.lastWatermarkEpoch
                    ? formatDate(new Date(gmailStatus.lastWatermarkEpoch * 1000).toISOString())
                    : 'Sets on first sync'}
                </div>
              </div>
            </div>

            {lastSummary && (
              <div style={{ fontSize: '12.5px', color: 'var(--ink-secondary)', background: 'var(--surface-elevated)', border: '1px solid var(--line)', borderRadius: 'var(--radius-md)', padding: '10px 14px', marginBottom: '18px' }}>
                Last run ({formatDate(lastSummary.ranAt)}{lastSummary.lookbackDays ? `, ${lastSummary.lookbackDays}d scan` : ''}):{' '}
                <strong>{lastSummary.scanned}</strong> scanned ·{' '}
                <strong>{lastSummary.ingested}</strong> Shopify ticket(s) ·{' '}
                <strong>{lastSummary.filteredNonShopify}</strong> non-Shopify filtered ·{' '}
                <strong>{lastSummary.autoReplied}</strong> auto-replied ·{' '}
                <strong>{lastSummary.skipped}</strong> skipped
              </div>
            )}

            <div className="form-field" style={{ marginBottom: '16px', maxWidth: '380px' }}>
              <label htmlFor="support-gmail-hint" className="field-label">Google account hint (optional)</label>
              <input
                id="support-gmail-hint"
                type="email"
                value={gmailHint}
                onChange={(e) => setGmailHint(e.target.value)}
                placeholder="contact@youthnic.com"
              />
            </div>

            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center', marginBottom: '18px' }}>
              <button
                type="button"
                className="button button-secondary"
                disabled={isConnectingGmail || gmailStatus?.oauthConfigured === false}
                onClick={handleConnectGmail}
                style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', background: 'var(--panel)', color: 'var(--ink)' }}
              >
                <GmailLogo size={16} />
                <span>
                  {isConnectingGmail
                    ? 'Redirecting to Google…'
                    : gmailStatus?.configured
                      ? 'Reconnect Gmail'
                      : 'Connect Gmail'}
                </span>
              </button>

              {gmailStatus?.configured && (
                <>
                  <button
                    type="button"
                    className="button button-primary"
                    disabled={gmailSyncMutation.isPending}
                    onClick={() => gmailSyncMutation.mutate(undefined)}
                  >
                    <Icon name="refresh" size={14} />
                    <span>{gmailSyncMutation.isPending ? 'Syncing…' : 'Sync new emails'}</span>
                  </button>
                  <button
                    type="button"
                    className="button button-secondary"
                    disabled={gmailSyncMutation.isPending}
                    onClick={() => gmailSyncMutation.mutate(7)}
                  >
                    Scan last 7 days
                  </button>
                  <button
                    type="button"
                    className="button button-secondary"
                    disabled={gmailSyncMutation.isPending}
                    onClick={() => gmailSyncMutation.mutate(30)}
                  >
                    Scan last 30 days
                  </button>
                  <button
                    type="button"
                    className="button button-ghost"
                    style={{ color: 'var(--tone-danger-fg)' }}
                    disabled={gmailDisconnectMutation.isPending}
                    onClick={() => gmailDisconnectMutation.mutate()}
                  >
                    {gmailDisconnectMutation.isPending ? 'Disconnecting…' : 'Disconnect Gmail'}
                  </button>
                </>
              )}
            </div>

            <div style={{ fontSize: '12px', color: 'var(--muted)', background: 'var(--surface-elevated)', border: '1px solid var(--line)', borderRadius: 'var(--radius-md)', padding: '12px 14px', lineHeight: 1.65 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <span><strong>Authorized redirect URI:</strong> <code style={{ userSelect: 'all' }}>{redirectUri}</code></span>
                <button
                  type="button"
                  className="button button-ghost"
                  style={{ height: '26px', padding: '0 8px', fontSize: '12px' }}
                  onClick={() => {
                    navigator.clipboard?.writeText(redirectUri).then(() => toast.toast('success', 'Redirect URI copied.')).catch(() => {})
                  }}
                >
                  <Icon name="copy" size={12} /> Copy
                </button>
              </div>
              <div>
                Refresh token is encrypted with <code>AES-256-GCM</code> in PostgreSQL and isolated from the Easebuzz settlement mailbox (<code>returnorders@vbexports.co.in</code>).
              </div>
            </div>
          </Panel>
        </div>
      )}

      {/* ─── Knowledge Base Tab ───────────────────────────────── */}
      {deskSection === 'KNOWLEDGE' && (
        <div id="support-panel-knowledge" role="tabpanel" aria-labelledby="support-tab-knowledge">
          <Panel style={{ padding: '20px' }}>
            <PanelHeading eyebrow="Reusable answers" title="Learned resolution patterns" />
            <p style={{ margin: '6px 0 0', fontSize: '12.5px', color: 'var(--muted)' }}>
              Approved reply patterns matched offline before calling the AI model.
            </p>
            <div style={{ display: 'grid', gap: '10px', marginTop: '14px' }}>
              {(patternsQuery.data?.patterns || []).length === 0 && (
                <div className="support-empty">
                  <Icon name="zap" size={24} />
                  <div>No learned patterns yet. Keep “Teach to knowledge base” checked when replying to save a reusable answer.</div>
                </div>
              )}
              {(patternsQuery.data?.patterns || []).map((pat: any) => (
                <div key={pat.id || pat.patternKey} className="support-kpi" style={{ padding: '14px' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                    <strong style={{ fontSize: '13px', color: 'var(--ink)' }}>{pat.patternKey}</strong>
                    <span className="tone-chip tone-chip--info">{categoryLabel(pat.intent || pat.recommendedUrgency || 'PATTERN')}</span>
                  </div>
                  {pat.keywords && (
                    <div style={{ fontSize: '12px', color: 'var(--muted)', marginTop: '4px' }}>Keywords: {pat.keywords}</div>
                  )}
                  {pat.approvedReply && (
                    <div style={{ fontSize: '12.5px', color: 'var(--ink)', marginTop: '8px', whiteSpace: 'pre-wrap' }}>
                      {pat.approvedReply}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </Panel>
        </div>
      )}

      {/* ─── Inbox & Tickets Tab ──────────────────────────────── */}
      {deskSection === 'INBOX' && (
        <div id="support-panel-inbox" role="tabpanel" aria-labelledby="support-tab-inbox">
          <div className="support-toolbar">
            <div className="segmented-tabs-container">
              <button type="button" className={`tab-trigger-21st ${activeTab === 'ALL' ? 'active' : ''}`} onClick={() => setActiveTab('ALL')}>
                All <span className="tab-badge">{emailsQuery.data?.total ?? 0}</span>
              </button>
              <button
                type="button"
                className={`tab-trigger-21st ${activeTab === 'HUMAN' ? 'active' : ''}`}
                style={{ color: activeTab === 'HUMAN' ? 'var(--tone-danger-fg)' : undefined }}
                onClick={() => setActiveTab('HUMAN')}
              >
                Needs human <span className="tab-badge">{emailsQuery.data?.humanQueueCount ?? 0}</span>
              </button>
              <button
                type="button"
                className={`tab-trigger-21st ${activeTab === 'URGENT' ? 'active' : ''}`}
                style={{ color: activeTab === 'URGENT' ? 'var(--tone-danger-fg)' : undefined }}
                onClick={() => setActiveTab('URGENT')}
              >
                Urgent <span className="tab-badge">{emailsQuery.data?.urgentCount ?? 0}</span>
              </button>
              <button type="button" className={`tab-trigger-21st ${activeTab === 'RETURNS' ? 'active' : ''}`} onClick={() => setActiveTab('RETURNS')}>
                Returns <span className="tab-badge">{emailsQuery.data?.returnCount ?? 0}</span>
              </button>
              <button type="button" className={`tab-trigger-21st ${activeTab === 'REFUNDS' ? 'active' : ''}`} onClick={() => setActiveTab('REFUNDS')}>
                Refunds
              </button>
              <button type="button" className={`tab-trigger-21st ${activeTab === 'DELAYS' ? 'active' : ''}`} onClick={() => setActiveTab('DELAYS')}>
                Transit delays
              </button>
              <button type="button" className={`tab-trigger-21st ${activeTab === 'RESOLVED' ? 'active' : ''}`} onClick={() => setActiveTab('RESOLVED')}>
                Resolved
              </button>
            </div>

            <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
              <button
                type="button"
                className="button button-secondary"
                style={{ height: '36px', padding: '0 12px', fontSize: '12.5px' }}
                disabled={retriageMutation.isPending}
                onClick={() => retriageMutation.mutate()}
                title="Re-clean quoted mail, re-classify refund/exchange intent, and refresh grounded drafts"
              >
                <Icon name="refresh" size={13} />
                <span>{retriageMutation.isPending ? 'Refreshing…' : 'Re-triage open'}</span>
              </button>
              <div className="search-field" style={{ maxWidth: '300px' }}>
                <Icon name="search" size={14} />
                <input
                  aria-label="Search support tickets by customer, email, or order"
                  placeholder="Search customer, order #…"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                />
              </div>
            </div>
          </div>

          <div className="support-workspace-grid">
            {/* Queue list */}
            <Panel style={{ maxHeight: 'calc(100vh - 280px)', overflowY: 'auto', padding: '8px' }}>
              <div style={{ display: 'grid', gap: '8px' }}>
                {emailsQuery.isLoading && <LoadingState label="Loading Shopify support tickets…" />}
                {tickets.length === 0 && !emailsQuery.isLoading && (
                  <div className="support-empty">
                    <Icon name="mail" size={28} />
                    <div style={{ fontSize: '13.5px', fontWeight: 600, color: 'var(--ink)' }}>
                      {gmailStatus?.configured ? 'No Shopify tickets imported yet' : 'No support tickets in this queue'}
                    </div>
                    <div style={{ fontSize: '12.5px', maxWidth: '280px', lineHeight: 1.5 }}>
                      {gmailStatus?.configured
                        ? 'Your inbox started from now forward so old emails do not flood this desk. Scan the last 7 or 30 days to pull existing Shopify customer queries.'
                        : 'Connect Gmail to pull customer order emails automatically, or simulate an inquiry to test triage.'}
                    </div>
                    <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', justifyContent: 'center', marginTop: '6px' }}>
                      {gmailStatus?.configured ? (
                        <>
                          <button
                            type="button"
                            className="button button-primary"
                            disabled={gmailSyncMutation.isPending}
                            onClick={() => gmailSyncMutation.mutate(7)}
                          >
                            {gmailSyncMutation.isPending ? 'Scanning…' : 'Scan last 7 days'}
                          </button>
                          <button
                            type="button"
                            className="button button-secondary"
                            disabled={gmailSyncMutation.isPending}
                            onClick={() => gmailSyncMutation.mutate(30)}
                          >
                            Scan last 30 days
                          </button>
                          <button
                            type="button"
                            className="button button-ghost"
                            disabled={gmailSyncMutation.isPending}
                            onClick={() => gmailSyncMutation.mutate(undefined)}
                          >
                            Sync new
                          </button>
                        </>
                      ) : (
                        <button type="button" className="button button-primary" onClick={() => setDeskSection('GMAIL')}>
                          Connect Gmail
                        </button>
                      )}
                    </div>
                  </div>
                )}

                {tickets.map((ticket) => {
                  const isSelected = selectedTicketId === ticket.id
                  const isUrgent = ticket.urgency === 'URGENT'
                  const matchChip = matchSourceLabel(ticket.aiAnalysis?.matchedBy)
                  return (
                    <button
                      key={ticket.id}
                      type="button"
                      onClick={() => setSelectedTicketId(ticket.id)}
                      className={`ticket-card-btn ${isUrgent ? 'is-urgent' : ''} ${isSelected ? 'is-selected' : ''}`}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '8px', marginBottom: '5px' }}>
                        <div style={{ display: 'flex', gap: '5px', alignItems: 'center', flexWrap: 'wrap' }}>
                          {isUrgent ? (
                            <span className="tone-chip tone-chip--danger">Urgent</span>
                          ) : ticket.urgency === 'HIGH' ? (
                            <span className="tone-chip tone-chip--warning">High</span>
                          ) : null}
                          <span className="tone-chip tone-chip--info">{categoryLabel(ticket.category)}</span>
                          {ticket.shopifyOrderName && (
                            <span style={{ fontSize: '12px', color: 'var(--ink)', fontWeight: 600 }}>
                              {ticket.shopifyOrderName}
                            </span>
                          )}
                          {!ticket.shopifyOrderName && matchChip && (
                            <span style={{ fontSize: '11.5px', color: 'var(--muted)' }}>{matchChip}</span>
                          )}
                        </div>
                        <span style={{ fontSize: '11.5px', color: 'var(--muted)', whiteSpace: 'nowrap' }}>
                          {formatDate(ticket.createdAt)}
                        </span>
                      </div>

                      <div style={{ fontWeight: 600, fontSize: '13px', color: 'var(--ink)', marginBottom: '2px' }}>
                        {ticket.subject}
                      </div>
                      <div style={{ fontSize: '12px', color: 'var(--muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {ticket.cleanLatestText || ticket.bodyText}
                      </div>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: '6px', fontSize: '12px', color: 'var(--muted)' }}>
                        <span>{ticket.fromName || ticket.fromEmail}</span>
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                          {ticket.llmHandled && <span className="tone-chip tone-chip--info" style={{ fontSize: '10.5px', padding: '1px 6px' }}>LLM</span>}
                          {ticket.needsHuman && <span className="tone-chip tone-chip--danger" style={{ fontSize: '10.5px', padding: '1px 6px' }}>Review</span>}
                          <span style={{ fontWeight: 600, color: ticket.status === 'RESOLVED' ? 'var(--tone-success-fg)' : ticket.status === 'REPLIED' ? 'var(--tone-info-fg)' : 'var(--tone-warning-fg)' }}>
                            {ticket.status === 'RESOLVED' ? 'Resolved' : ticket.status === 'REPLIED' ? 'Replied' : 'Open'}
                          </span>
                        </span>
                      </div>
                    </button>
                  )
                })}
              </div>
            </Panel>

            {/* Ticket workspace */}
            {activeTicket ? (
              <div style={{ display: 'grid', gap: '14px' }}>
                {/* Order & ticket context */}
                <Panel style={{ padding: '18px' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '12px', marginBottom: '12px' }}>
                    <div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                        <h3 style={{ margin: 0, fontSize: '16px', fontWeight: 700, color: 'var(--ink)' }}>
                          Ticket #{activeTicket.id} · {activeTicket.fromName || activeTicket.fromEmail}
                        </h3>
                        {(activeTicket.needsHuman || activeTicket.urgency === 'URGENT') && (
                          <span className="tone-chip tone-chip--danger">
                            {activeTicket.needsHumanReason ? 'Human review needed' : 'Action required'}
                          </span>
                        )}
                        {activeTicket.llmHandled && (
                          <span className="tone-chip tone-chip--info">LLM Auto-Replied</span>
                        )}
                        {activeMatchLabel && (
                          <span className="tone-chip">Matched by {activeMatchLabel}</span>
                        )}
                      </div>
                      {activeTicket.needsHuman && activeTicket.needsHumanReason && (
                        <div style={{ fontSize: '12px', color: 'var(--tone-danger-fg)', marginTop: '4px', fontWeight: 500 }}>
                          Escalation reason: {activeTicket.needsHumanReason}
                        </div>
                      )}
                      <div style={{ fontSize: '12.5px', color: 'var(--muted)', marginTop: '3px' }}>
                        From <strong style={{ color: 'var(--ink-secondary)' }}>{activeTicket.fromEmail}</strong> · {formatDate(activeTicket.createdAt)}
                        {isThreaded && ' · Gmail thread linked'}
                      </div>
                    </div>

                    <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        className="button button-secondary"
                        style={{ height: '32px', padding: '0 10px', fontSize: '12.5px' }}
                        onClick={() => setShowHistoryDrawer((v) => !v)}
                      >
                        <Icon name="clock" size={13} />
                        <span>Timeline</span>
                      </button>
                      {activeTicket.order && (
                        <button
                          type="button"
                          className="button button-secondary"
                          style={{ height: '32px', padding: '0 10px', fontSize: '12.5px' }}
                          onClick={() => navigate(`/orders/${activeTicket.order?.id}`)}
                        >
                          <Icon name="external" size={13} />
                          <span>Open order</span>
                        </button>
                      )}
                    </div>
                  </div>

                  {activeTicket.order ? (
                    <div style={{ display: 'grid', gap: '10px' }}>
                      <div className="support-order-grid">
                        <div>
                          <div className="support-fact-label">Order &amp; total</div>
                          <div className="support-fact-value">
                            {activeTicket.order.shopifyOrderName} · {formatMoney(activeTicket.order.totalAmount)}
                          </div>
                        </div>
                        <div>
                          <div className="support-fact-label">Status</div>
                          <div className="support-fact-value">{activeTicket.order.status}</div>
                        </div>
                        <div>
                          <div className="support-fact-label">Payment</div>
                          <div className="support-fact-value">{activeTicket.order.paymentMethod || '—'}</div>
                        </div>
                        <div>
                          <div className="support-fact-label">Courier &amp; AWB</div>
                          <div className="support-fact-value">
                            {activeShipment?.waybillNumber ? (
                              <a
                                href={carrierTrackingUrl(activeShipment.courier, activeShipment.waybillNumber)}
                                target="_blank"
                                rel="noreferrer"
                                style={{ color: 'var(--tone-info-fg)', textDecoration: 'none' }}
                              >
                                {activeCourierName} · {activeShipment.waybillNumber} ↗
                              </a>
                            ) : (
                              'Awaiting AWB'
                            )}
                          </div>
                        </div>
                        {activeShipment?.trackingLocation && (
                          <div>
                            <div className="support-fact-label">Latest scan</div>
                            <div className="support-fact-value">{activeShipment.trackingLocation}</div>
                          </div>
                        )}
                        {latestReturn && (
                          <div>
                            <div className="support-fact-label">{latestReturn.isExchange ? 'Exchange' : 'Return'}</div>
                            <div className="support-fact-value">
                              {latestReturn.returnStatus}
                              {latestReturn.returnWaybillNumber ? ` · ${latestReturn.returnWaybillNumber}` : ''}
                            </div>
                          </div>
                        )}
                        {(activeRefundRrn || activeRefundArn) && (
                          <div>
                            <div className="support-fact-label">Refund ref</div>
                            <div className="support-fact-value">
                              {activeRefundRrn ? `RRN ${activeRefundRrn}` : `ARN ${activeRefundArn}`}
                            </div>
                          </div>
                        )}
                      </div>

                      {activeTicket.order.items && activeTicket.order.items.length > 0 && (
                        <div style={{ fontSize: '12px', color: 'var(--muted)' }}>
                          Items:{' '}
                          {activeTicket.order.items
                            .map((it) => `${it.title}${it.variantTitle ? ` (${it.variantTitle})` : ''} ×${it.quantity}`)
                            .join(', ')}
                        </div>
                      )}

                      {activeTicket.order.hasUrgentSupport && (
                        <div style={{ fontSize: '12.5px', fontWeight: 600, color: 'var(--tone-danger-fg)', background: 'var(--tone-danger-bg)', border: '1px solid var(--tone-danger-border)', borderRadius: 'var(--radius-md)', padding: '6px 10px' }}>
                          Order flag: {activeTicket.order.supportFlag || 'Urgent support'}
                        </div>
                      )}

                      {exchangeAlert?.isCritical && (
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px', flexWrap: 'wrap', fontSize: '12.5px', color: 'var(--tone-danger-fg)', background: 'var(--tone-danger-bg)', border: '1px solid var(--tone-danger-border)', borderRadius: 'var(--radius-md)', padding: '10px 12px' }}>
                          <div>
                            <strong>Critical exchange pending dispatch:</strong> {exchangeAlert.exchangeOrderName || 'Replacement'} for {exchangeAlert.parentOrderName || activeTicket.order.shopifyOrderName} has not been dispatched yet.
                          </div>
                          {exchangeAlert.exchangeOrderId && (
                            <button
                              type="button"
                              className="button button-secondary"
                              style={{ height: '30px', padding: '0 10px', fontSize: '12px' }}
                              onClick={() => navigate(`/orders/${exchangeAlert.exchangeOrderId}`)}
                            >
                              Open exchange order
                            </button>
                          )}
                        </div>
                      )}

                      {relatedOrders.length > 1 && (
                        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', fontSize: '12px' }}>
                          <span style={{ color: 'var(--muted)' }}>All customer orders:</span>
                          {relatedOrders.map((ro) => (
                            <button
                              key={ro.id}
                              type="button"
                              className={`tone-chip ${ro.undispatched && ro.isExchangeForward ? 'tone-chip--danger' : 'tone-chip--info'}`}
                              style={{ cursor: 'pointer', border: 0 }}
                              onClick={() => navigate(`/orders/${ro.id}`)}
                              title={`Open ${ro.shopifyOrderName}`}
                            >
                              {ro.shopifyOrderName} · {ro.status}
                              {ro.undispatched && ro.isExchangeForward ? ' (Not dispatched)' : ''}
                            </button>
                          ))}
                        </div>
                      )}

                      {isCodTicketOrder && codReturn && (
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px', flexWrap: 'wrap', fontSize: '12.5px', background: 'var(--surface-elevated)', border: '1px solid var(--line)', borderRadius: 'var(--radius-md)', padding: '10px 12px' }}>
                          <div>
                            <strong style={{ color: 'var(--ink)' }}>COD refund link:</strong>{' '}
                            {codShared ? (
                              <span style={{ color: 'var(--tone-success-fg)' }}>Submitted &amp; locked ({codShared.masked})</span>
                            ) : (
                              <span style={{ color: 'var(--muted)' }}>Permanent order link ready (one-time UPI / bank form, shows RRN once paid).</span>
                            )}
                          </div>
                          <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                            {activeTicket.codPortalLink && (
                              <button
                                type="button"
                                className="button button-ghost"
                                style={{ height: '30px', padding: '0 8px', fontSize: '12px' }}
                                onClick={() => {
                                  navigator.clipboard
                                    ?.writeText(activeTicket.codPortalLink || '')
                                    .then(() => toast.toast('success', 'Permanent order refund link copied.'))
                                    .catch(() => window.prompt('Copy permanent link:', activeTicket.codPortalLink || ''))
                                }}
                              >
                                <Icon name="copy" size={12} /> Copy link
                              </button>
                            )}
                            {!codShared && (
                              <button
                                type="button"
                                className="button button-secondary"
                                style={{ height: '30px', padding: '0 10px', fontSize: '12px' }}
                                disabled={codFormMutation.isPending}
                                onClick={() => codFormMutation.mutate({ ticketId: activeTicket.id, returnId: codReturn.id })}
                              >
                                {codFormMutation.isPending ? 'Sending…' : 'Send form (WhatsApp + Email)'}
                              </button>
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  ) : (
                    <div style={{ fontSize: '12.5px', color: 'var(--muted)', background: 'var(--surface-elevated)', border: '1px solid var(--line)', borderRadius: 'var(--radius-md)', padding: '10px 12px' }}>
                      No matching Shopify order found automatically. Ask the customer for their order number (for example #26YOU7009) before promising status or refunds.
                    </div>
                  )}
                </Panel>

                {/* Customer message — clean latest reply above the fold */}
                <Panel style={{ padding: '18px' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap', marginBottom: '10px' }}>
                    <h4 style={{ margin: 0, fontSize: '14px', fontWeight: 700, color: 'var(--ink)' }}>{activeTicket.subject}</h4>
                    <span style={{ fontSize: '12px', color: 'var(--muted)' }}>To {activeTicket.toEmail}</span>
                  </div>
                  {activeTicket.lastYouthnicNote && (
                    <div style={{ fontSize: '12px', color: 'var(--muted)', background: 'var(--surface-elevated)', borderLeft: '3px solid var(--tone-info-fg)', borderRadius: '4px', padding: '6px 10px', marginBottom: '10px' }}>
                      <strong style={{ color: 'var(--ink-secondary)' }}>Prior Youthnic reply:</strong> {activeTicket.lastYouthnicNote}
                    </div>
                  )}
                  <div className="support-message-body">{activeTicket.cleanLatestText || activeTicket.bodyText}</div>
                  {activeTicket.hasQuotedHistory && activeTicket.bodyText && (
                    <details style={{ marginTop: '8px', fontSize: '12px', color: 'var(--muted)' }}>
                      <summary style={{ cursor: 'pointer', userSelect: 'none' }}>Show quoted email history</summary>
                      <pre style={{ margin: '8px 0 0', whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontFamily: 'inherit', fontSize: '11.5px', lineHeight: 1.5, maxHeight: '200px', overflowY: 'auto', padding: '10px', borderRadius: 'var(--radius-md)', border: '1px solid var(--line)', background: 'var(--surface-elevated)' }}>
                        {activeTicket.bodyText}
                      </pre>
                    </details>
                  )}

                  {/* Compact triage line */}
                  <div style={{ display: 'flex', gap: '16px', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', marginTop: '12px', paddingTop: '10px', borderTop: '1px solid var(--line)', fontSize: '12.5px' }}>
                    <div style={{ display: 'flex', gap: '14px', flexWrap: 'wrap', alignItems: 'center' }}>
                      <span><span style={{ color: 'var(--muted)' }}>Category:</span> <strong>{categoryLabel(activeTicket.category)}</strong></span>
                      <span><span style={{ color: 'var(--muted)' }}>Urgency:</span> <strong style={{ color: activeTicket.urgency === 'URGENT' ? 'var(--tone-danger-fg)' : 'var(--ink)' }}>{activeTicket.urgency}</strong></span>
                      <span><span style={{ color: 'var(--muted)' }}>Sentiment:</span> <strong>{activeTicket.sentiment}</strong></span>
                      <span><span style={{ color: 'var(--muted)' }}>Confidence:</span> <strong>{Math.round((activeTicket.aiAnalysis?.confidence ?? 0.9) * 100)}%</strong></span>
                      {activeTicket.aiAnalysis?.isLearnedMatch && (
                        <span className="tone-chip tone-chip--success">Learned pattern</span>
                      )}
                    </div>
                    <button
                      type="button"
                      className="button button-ghost"
                      style={{ height: '30px', padding: '0 8px', fontSize: '12px' }}
                      disabled={isReanalyzing}
                      onClick={handleReanalyzeWithMetaLlm}
                    >
                      <Icon name="refresh" size={13} />
                      <span>{isReanalyzing ? 'Analyzing…' : 'Re-analyze'}</span>
                    </button>
                  </div>
                </Panel>

                {/* Reply composer right above the fold */}
                <Panel style={{ padding: '18px' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px', marginBottom: '12px' }}>
                    <div>
                      <h4 style={{ margin: 0, fontSize: '14px', fontWeight: 700, color: 'var(--ink)' }}>Reply</h4>
                      <span style={{ fontSize: '12px', color: 'var(--muted)' }}>
                        Sends from Youthnic &lt;{senderEmail}&gt;{isThreaded ? ' in the customer’s Gmail thread' : ''}
                      </span>
                    </div>
                    <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        className="button button-secondary"
                        style={{ height: '30px', padding: '0 10px', fontSize: '12px' }}
                        disabled={draftMutation.isPending}
                        onClick={() => draftMutation.mutate(activeTicket.id)}
                      >
                        <Icon name="refresh" size={12} />
                        <span>{draftMutation.isPending ? 'Building…' : 'Rebuild draft from order'}</span>
                      </button>
                      <button
                        type="button"
                        className="button button-ghost"
                        style={{ height: '30px', padding: '0 8px', fontSize: '12px' }}
                        onClick={() => setReplyText(activeTicket.suggestedReply || '')}
                      >
                        Reset draft
                      </button>
                    </div>
                  </div>

                  <div style={{ display: 'grid', gap: '12px' }}>
                    <div className="form-field">
                      <label htmlFor="support-reply-subject" className="field-label">Subject</label>
                      <input
                        id="support-reply-subject"
                        value={replySubject}
                        onChange={(e) => setReplySubject(e.target.value)}
                      />
                    </div>

                    <div className="form-field">
                      <label htmlFor="support-reply-body" className="field-label">Message</label>
                      <textarea
                        id="support-reply-body"
                        rows={7}
                        style={{ fontFamily: 'inherit', fontSize: '13px', lineHeight: 1.6, padding: '10px 12px', borderRadius: 'var(--radius-md)', border: '1px solid var(--line)', background: 'var(--panel)', color: 'var(--ink)' }}
                        value={replyText}
                        onChange={(e) => setReplyText(e.target.value)}
                      />
                    </div>

                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '10px' }}>
                      <div style={{ display: 'flex', gap: '16px', alignItems: 'center', flexWrap: 'wrap' }}>
                        <label htmlFor="support-learn-toggle" style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12.5px', cursor: 'pointer', color: 'var(--ink-secondary)' }}>
                          <input
                            id="support-learn-toggle"
                            type="checkbox"
                            checked={learnPatternToggle}
                            onChange={(e) => setLearnPatternToggle(e.target.checked)}
                          />
                          <span>Teach to knowledge base</span>
                        </label>
                        <label htmlFor="support-resolve-toggle" style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12.5px', cursor: 'pointer', color: 'var(--ink-secondary)' }}>
                          <input
                            id="support-resolve-toggle"
                            type="checkbox"
                            checked={markResolvedToggle}
                            onChange={(e) => setMarkResolvedToggle(e.target.checked)}
                          />
                          <span>Mark resolved</span>
                        </label>
                      </div>

                      <button
                        type="button"
                        className="button button-primary"
                        disabled={replyMutation.isPending || !replyText.trim()}
                        onClick={() =>
                          replyMutation.mutate({
                            id: activeTicket.id,
                            replyText,
                            customSubject: replySubject,
                            fromEmail: senderEmail,
                            resolved: markResolvedToggle,
                            learnPattern: learnPatternToggle,
                          })
                        }
                      >
                        {replyMutation.isPending ? 'Sending…' : 'Send reply'}
                      </button>
                    </div>
                  </div>
                </Panel>

                {agentMemoryQuery.data?.memory && (
                  <Panel style={{ padding: '14px 18px' }}>
                    <details>
                      <summary style={{ cursor: 'pointer', display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '13px', fontWeight: 600, color: 'var(--ink)' }}>
                        <span>Customer memory &amp; learned facts</span>
                        <span className="tone-chip tone-chip--info">
                          Trust {agentMemoryQuery.data.memory.profile?.trustScore ?? 85}/100
                        </span>
                      </summary>
                      <div style={{ marginTop: '10px', fontSize: '12.5px', color: 'var(--ink-secondary)', lineHeight: 1.6 }}>
                        {agentMemoryQuery.data.memory.longTermFacts?.length > 0
                          ? agentMemoryQuery.data.memory.longTermFacts.join(' · ')
                          : 'No prior facts recorded yet.'}
                      </div>
                      {agentMemoryQuery.data.memory.actionHistory?.length > 0 && (
                        <div style={{ marginTop: '8px', paddingTop: '8px', borderTop: '1px solid var(--line)', display: 'grid', gap: '4px', fontSize: '12px' }}>
                          {agentMemoryQuery.data.memory.actionHistory.slice(-3).map((act: any, idx: number) => (
                            <div key={idx} style={{ display: 'flex', justifyContent: 'space-between', gap: '8px', color: 'var(--ink-secondary)' }}>
                              <span><strong style={{ color: 'var(--ink)' }}>{act.actionType}</strong> — {act.reason}</span>
                              <span style={{ color: 'var(--muted)', whiteSpace: 'nowrap' }}>{formatDate(act.timestamp)}</span>
                            </div>
                          ))}
                        </div>
                      )}
                    </details>
                  </Panel>
                )}

                {showHistoryDrawer && (
                  <Panel style={{ padding: '16px 18px' }}>
                    <PanelHeading
                      eyebrow="Customer activity"
                      title={`Timeline for ${activeTicket.fromEmail}`}
                      action={
                        <button type="button" className="button button-ghost" onClick={() => setShowHistoryDrawer(false)}>
                          Close
                        </button>
                      }
                    />
                    <div style={{ display: 'grid', gap: '8px', marginTop: '10px' }}>
                      {(customerHistoryQuery.data?.firebaseEvents || []).length === 0 && (
                        <div style={{ fontSize: '12.5px', color: 'var(--muted)', padding: '12px 0' }}>
                          No prior events recorded for this customer yet.
                        </div>
                      )}
                      {customerHistoryQuery.data?.firebaseEvents?.map((ev, idx) => (
                        <div
                          key={ev.id || idx}
                          style={{ padding: '10px 12px', borderRadius: 'var(--radius-md)', border: '1px solid var(--line)', background: 'var(--surface-elevated)', fontSize: '12.5px' }}
                        >
                          <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '2px', gap: '8px' }}>
                            <strong style={{ color: 'var(--ink)' }}>{ev.channel === 'WHATSAPP' ? 'WhatsApp' : 'Email'}: {ev.title}</strong>
                            <span style={{ fontSize: '12px', color: 'var(--muted)', whiteSpace: 'nowrap' }}>{formatDate(ev.timestamp)}</span>
                          </div>
                          <div style={{ color: 'var(--muted)', fontSize: '12px' }}>{ev.description}</div>
                        </div>
                      ))}
                    </div>
                  </Panel>
                )}
              </div>
            ) : (
              <Panel style={{ padding: '40px 24px' }}>
                <div className="support-empty">
                  <Icon name="mail" size={28} />
                  <h4 style={{ margin: '4px 0 0', fontSize: '15px', color: 'var(--ink)' }}>Select a ticket</h4>
                  <p style={{ margin: 0, fontSize: '12.5px', maxWidth: '340px', lineHeight: 1.5 }}>
                    Choose a Shopify inquiry on the left to review order details, courier tracking, return status, and the grounded reply draft.
                  </p>
                </div>
              </Panel>
            )}
          </div>
        </div>
      )}

      {/* Simulate modal */}
      <Modal
        isOpen={isSimulateModalOpen}
        onClose={() => setIsSimulateModalOpen(false)}
        title="Simulate inbound customer email"
        description="Test triage, order matching, and grounded reply drafting without waiting for a real inbox message."
        maxWidth={600}
      >
        <div style={{ marginBottom: '14px' }}>
          <span style={{ fontSize: '12px', fontWeight: 600, color: 'var(--muted)', display: 'block', marginBottom: '6px' }}>
            Quick scenarios
          </span>
          <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
            <button
              type="button"
              className="button button-secondary"
              style={{ height: '30px', padding: '0 10px', fontSize: '12px' }}
              onClick={() => {
                setSimSubject('Received damaged floral kurti with torn stitch')
                setSimBody('Hi Youthnic, I opened my package for order #26YOU5752 today and the kurti has torn stitching on the side seam. This is urgent as I need a return or refund.')
              }}
            >
              Damaged item
            </button>
            <button
              type="button"
              className="button button-secondary"
              style={{ height: '30px', padding: '0 10px', fontSize: '12px' }}
              onClick={() => {
                setSimSubject('Size fitting issue, need exchange')
                setSimBody('Dear Youthnic, the kurti set I received is Size S and tight around the chest. Can I exchange it for Size M?')
              }}
            >
              Size exchange
            </button>
            <button
              type="button"
              className="button button-secondary"
              style={{ height: '30px', padding: '0 10px', fontSize: '12px' }}
              onClick={() => {
                setSimSubject('Where is my package?')
                setSimBody('Hello, my order #26YOU5752 has not arrived yet. Please confirm the current tracking status and ETA.')
              }}
            >
              Transit delay
            </button>
            <button
              type="button"
              className="button button-secondary"
              style={{ height: '30px', padding: '0 10px', fontSize: '12px' }}
              onClick={() => {
                setSimSubject('Delivery marked unreachable without call')
                setSimBody('I was home all day waiting. Suddenly tracking shows customer unreachable, but the rider never called me.')
              }}
            >
              Fake attempt
            </button>
          </div>
        </div>

        <form
          onSubmit={(e: FormEvent) => {
            e.preventDefault()
            simulateMutation.mutate({
              fromEmail: simFromEmail,
              fromName: simFromName,
              subject: simSubject,
              bodyText: simBody,
              orderNumber: simOrderNumber || undefined,
              toEmail: 'contact@youthnic.com',
            })
          }}
          style={{ display: 'grid', gap: '12px' }}
        >
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' }}>
            <div className="form-field">
              <label htmlFor="sim-from-name" className="field-label">Customer name</label>
              <input id="sim-from-name" value={simFromName} onChange={(e) => setSimFromName(e.target.value)} required />
            </div>
            <div className="form-field">
              <label htmlFor="sim-from-email" className="field-label">Customer email</label>
              <input id="sim-from-email" type="email" value={simFromEmail} onChange={(e) => setSimFromEmail(e.target.value)} required />
            </div>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' }}>
            <div className="form-field">
              <label htmlFor="sim-order-number" className="field-label">Order number (optional)</label>
              <input id="sim-order-number" placeholder="#26YOU5752" value={simOrderNumber} onChange={(e) => setSimOrderNumber(e.target.value)} />
            </div>
            <div className="form-field">
              <label htmlFor="sim-dest-inbox" className="field-label">Destination inbox</label>
              <input id="sim-dest-inbox" disabled value="contact@youthnic.com" style={{ background: 'var(--surface-elevated)' }} />
            </div>
          </div>

          <div className="form-field">
            <label htmlFor="sim-subject" className="field-label">Subject</label>
            <input id="sim-subject" value={simSubject} onChange={(e) => setSimSubject(e.target.value)} required />
          </div>

          <div className="form-field">
            <label htmlFor="sim-body" className="field-label">Message</label>
            <textarea id="sim-body" rows={4} value={simBody} onChange={(e) => setSimBody(e.target.value)} required />
          </div>

          <div style={{ display: 'flex', gap: '8px', marginTop: '4px', justifyContent: 'flex-end' }}>
            <button type="button" className="button button-secondary" onClick={() => setIsSimulateModalOpen(false)}>
              Cancel
            </button>
            <button type="submit" className="button button-primary" disabled={simulateMutation.isPending}>
              {simulateMutation.isPending ? 'Analyzing…' : 'Create test ticket'}
            </button>
          </div>
        </form>
      </Modal>

      {/* Meta LLM API modal */}
      <Modal
        isOpen={isMetaModalOpen}
        onClose={() => setIsMetaModalOpen(false)}
        title="Meta Model API settings"
        description="Configure Muse Spark 1.3 for inbound triage."
        maxWidth={520}
      >
        <form onSubmit={handleUpdateMetaConfig} style={{ display: 'grid', gap: '14px' }}>
          <div className="form-field">
            <label htmlFor="meta-api-key-input" className="field-label">API key</label>
            <input
              id="meta-api-key-input"
              type="password"
              placeholder="Paste Meta MODEL_API_KEY"
              value={metaApiKeyInput}
              onChange={(e) => setMetaApiKeyInput(e.target.value)}
            />
            <span style={{ fontSize: '12px', color: 'var(--muted)' }}>
              Status: {metaConfigQuery.data?.config?.apiKeySet ? `Configured (${metaConfigQuery.data.config.maskedKey})` : 'Not set (offline fallback active)'}
            </span>
          </div>

          <div className="form-field">
            <label htmlFor="meta-model-input" className="field-label">Model</label>
            <input
              id="meta-model-input"
              type="text"
              value={metaModelInput}
              onChange={(e) => setMetaModelInput(e.target.value)}
            />
          </div>

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
            <button type="button" className="button button-secondary" onClick={() => setIsMetaModalOpen(false)}>
              Cancel
            </button>
            <button type="submit" className="button button-primary" disabled={isTestingMeta}>
              {isTestingMeta ? 'Saving…' : 'Save settings'}
            </button>
          </div>
        </form>
      </Modal>
    </div>
  )
}
