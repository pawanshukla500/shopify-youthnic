import { useState, useEffect, useRef, type FormEvent } from 'react'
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
  getCustomerAgentMemory,
  getMetaAgentConfig,
  updateMetaAgentConfig,
  updateSupportTicket,
  addSupportTicketComment,
  reanalyzeSupportTicket,
  runSupportTicketAction,
  apiError,
} from '../shared/api'
import { Icon, LoadingState, Modal, PageIntro, Panel, PanelHeading, useDocumentTitle, useToast } from '../components/UI'
import { GmailLogo } from '../components/GmailLogo'
import { HelpdeskTicketView } from '../components/HelpdeskTicketView'
import type { SupportActionType, SupportAutomationConfig } from '../shared/types'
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
  autoAcknowledge: true,
  aiReturnAssistant: true,
  autoCreateOrders: false,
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
  const [ticketScope, setTicketScope] = useState<'master' | 'archive'>('master')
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
      toast.toast('success', `Connected ${email} for two-way Gmail sync and threaded replies.`)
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
        `Updated ${res.updated} open ticket(s): ${res.refundDetected} refund status, ${res.exchangeCritical} critical exchange, ${res.flagged} with records to check.`
      )
      queryClient.invalidateQueries({ queryKey: ['support-emails'] })
      queryClient.invalidateQueries({ queryKey: ['support-email', selectedTicketId] })
    },
    onError: (err) => toast.toast('error', `Could not re-triage tickets: ${apiError(err)}`),
  })

  const actionMutation = useMutation({
    mutationFn: ({ id, type }: { id: number; type: SupportActionType }) => runSupportTicketAction(id, type),
    onSuccess: (res, { id }) => {
      if (id === selectedTicketId) setReplyText(res.draft)
      toast.toast(
        'success',
        res.result.alreadyDone ? 'This was already done. The draft has the details.' : 'Done. Check the draft and send it to the customer.'
      )
    },
    onError: (err) => toast.toast('error', `Not done: ${apiError(err)}`),
    onSettled: (_res, _err, { id }) => {
      queryClient.invalidateQueries({ queryKey: ['support-email', id] })
      queryClient.invalidateQueries({ queryKey: ['support-emails'] })
    },
  })

  const codFormMutation = useMutation({
    mutationFn: ({ ticketId, returnId, closeTicket = true }: { ticketId: number; returnId?: number; closeTicket?: boolean }) =>
      sendCodRefundFormLink(ticketId, returnId, closeTicket),
    onSuccess: (res) => {
      if (res.alreadyShared) {
        toast.toast('success', `Customer already submitted payout details: ${res.masked || 'on file'}.`)
      } else if (res.sentToOrderContact) {
        toast.toast('success', 'This sender is not the email on the order, so the form went to the order’s phone and email. Ticket stays open.')
      } else {
        toast.toast(
          'success',
          res.closed
            ? 'COD refund form sent via Gmail thread & WhatsApp. Ticket marked Resolved.'
            : 'Secure UPI / bank refund form sent in Gmail thread and WhatsApp.'
        )
      }
      queryClient.invalidateQueries({ queryKey: ['support-email', selectedTicketId] })
      queryClient.invalidateQueries({ queryKey: ['support-emails'] })
      queryClient.invalidateQueries({ queryKey: ['support-needs-attention'] })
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
    queryKey: ['support-emails', activeTab, debouncedSearch, ticketScope],
    queryFn: () => {
      let urgency: string | undefined
      let category: string | undefined
      let status: string | undefined
      if (activeTab === 'URGENT') urgency = 'URGENT'
      else if (activeTab === 'RETURNS') category = 'RETURN_REQUEST'
      else if (activeTab === 'REFUNDS') category = 'REFUND_STATUS'
      else if (activeTab === 'DELAYS') category = 'TRANSIT_DELAY'
      else if (activeTab === 'RESOLVED') status = 'RESOLVED'
      return getSupportEmails({ urgency, category, status, search: debouncedSearch || undefined, scope: ticketScope })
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

  const autoDraft = useRef({ id: 0, text: '' })
  useEffect(() => {
    if (!activeTicket) return
    if (selectedTicketId !== activeTicket.id) {
      setSelectedTicketId(activeTicket.id)
    }
    const { id, text } = autoDraft.current
    // Only a ticket still being worked on has a draft; never offer an already-sent message again.
    const working = activeTicket.status === 'OPEN' || activeTicket.status === 'IN_REVIEW'
    const draft = working ? activeTicket.suggestedReply || '' : ''
    if (id !== activeTicket.id) setReplySubject(`Re: ${activeTicket.subject.replace(/^(?:\s*re\s*:\s*)+/i, '')}`)
    // A refresh of the same ticket may replace an untouched draft, never what the operator typed.
    setReplyText((current) => (id !== activeTicket.id || current === text ? draft : current))
    autoDraft.current = { id: activeTicket.id, text: draft }
  }, [activeTicket?.id, activeTicket?.status, activeTicket?.suggestedReply])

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
    onSuccess: (data, variables) => {
      setReplyText((current) => (current === variables.replyText ? '' : current))
      toast.toast('success', `Reply sent in Gmail thread from Youthnic <${data.gmailResult?.fromEmail || senderEmail}> to ${data.ticket.fromEmail}.`)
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

  const updateTicketMutation = useMutation({
    mutationFn: ({ id, patch }: { id: number; patch: Parameters<typeof updateSupportTicket>[1] }) =>
      updateSupportTicket(id, patch),
    onSuccess: () => {
      toast.toast('success', 'Ticket updated.')
      queryClient.invalidateQueries({ queryKey: ['support-emails'] })
      queryClient.invalidateQueries({ queryKey: ['support-email', selectedTicketId] })
      queryClient.invalidateQueries({ queryKey: ['support-needs-attention'] })
    },
    onError: (err) => toast.toast('error', `Could not update ticket: ${apiError(err)}`),
  })

  const commentMutation = useMutation({
    mutationFn: ({ id, body }: { id: number; body: string }) => addSupportTicketComment(id, body),
    onSuccess: () => {
      toast.toast('success', 'Internal comment added.')
      queryClient.invalidateQueries({ queryKey: ['support-email', selectedTicketId] })
      queryClient.invalidateQueries({ queryKey: ['support-emails'] })
    },
    onError: (err) => toast.toast('error', `Could not save comment: ${apiError(err)}`),
  })

  const handleReanalyzeWithMetaLlm = async () => {
    if (!activeTicket) return
    try {
      setIsReanalyzing(true)
      const result = await reanalyzeSupportTicket(activeTicket.id)
      const modelName = result.pipeline?.modelUsed || result.email?.agentTrace?.modelUsed || 'muse-spark-1.3-contributor'
      toast.toast(
        'success',
        `Muse analyzed (${modelName}): ${categoryLabel(result.email.category)}.`
      )
      if (result.email.suggestedReply) {
        setReplyText(result.email.suggestedReply)
      }
      queryClient.invalidateQueries({ queryKey: ['support-emails'] })
      queryClient.invalidateQueries({ queryKey: ['support-email', activeTicket.id] })
      queryClient.invalidateQueries({ queryKey: ['agent-memory', activeTicket.fromEmail] })
      queryClient.invalidateQueries({ queryKey: ['customer-history', activeTicket.fromEmail] })
      queryClient.invalidateQueries({ queryKey: ['orders'] })
    } catch (err: any) {
      toast.toast('error', `Muse analysis failed: ${apiError(err)}`)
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
    Number(savedAutomation.autoAcknowledge) +
    Number(savedAutomation.aiReturnAssistant) +
    Number(savedAutomation.autoCreateOrders) +
    Number(savedAutomation.autoReplyOrderStatus) +
    Number(savedAutomation.autoReplyTransitDelay) +
    Number(savedAutomation.autoReplyRefundStatus)

  const compactTime = (iso: string) => {
    const ms = Date.now() - new Date(iso).getTime()
    if (!Number.isFinite(ms) || ms < 0) return formatDate(iso)
    const mins = Math.floor(ms / 60_000)
    if (mins < 60) return `${Math.max(1, mins)}m`
    const hrs = Math.floor(mins / 60)
    if (hrs < 24) return `${hrs}h`
    const days = Math.floor(hrs / 24)
    if (days < 7) return `${days}d`
    return new Date(iso).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })
  }

  return (
    <div className="support-shell">
      {/* Ultra-compact 44px Helpdesk toolbar (replaces 420px of stacked header/KPI chrome) */}
      <header className="support-topbar">
        <div className="support-topbar-left">
          <div className="support-nav-pills" role="tablist" aria-label="Support Desk sections">
            <button
              id="support-tab-inbox"
              type="button"
              role="tab"
              aria-selected={deskSection === 'INBOX'}
              aria-controls="support-panel-inbox"
              className={`support-nav-pill ${deskSection === 'INBOX' ? 'is-active' : ''}`}
              onClick={() => setDeskSection('INBOX')}
            >
              <Icon name="mail" size={13} />
              <span>Inbox</span>
              <span className="support-pill-count">{emailsQuery.data?.total ?? 0}</span>
            </button>
            <button
              id="support-tab-automation"
              type="button"
              role="tab"
              aria-selected={deskSection === 'AUTOMATION'}
              aria-controls="support-panel-automation"
              className={`support-nav-pill ${deskSection === 'AUTOMATION' ? 'is-active' : ''}`}
              onClick={() => setDeskSection('AUTOMATION')}
            >
              <Icon name="shield" size={13} />
              <span>Rules</span>
              <span className="support-pill-count">{activeAutoReplyCount > 0 ? `${activeAutoReplyCount} on` : 'Draft'}</span>
            </button>
            <button
              id="support-tab-gmail"
              type="button"
              role="tab"
              aria-selected={deskSection === 'GMAIL'}
              aria-controls="support-panel-gmail"
              className={`support-nav-pill ${deskSection === 'GMAIL' ? 'is-active' : ''}`}
              onClick={() => setDeskSection('GMAIL')}
            >
              <GmailLogo size={13} />
              <span>Gmail</span>
            </button>
            <button
              id="support-tab-knowledge"
              type="button"
              role="tab"
              aria-selected={deskSection === 'KNOWLEDGE'}
              aria-controls="support-panel-knowledge"
              className={`support-nav-pill ${deskSection === 'KNOWLEDGE' ? 'is-active' : ''}`}
              onClick={() => setDeskSection('KNOWLEDGE')}
            >
              <Icon name="zap" size={13} />
              <span>KB</span>
              <span className="support-pill-count">{patternsQuery.data?.patterns?.length ?? 0}</span>
            </button>
          </div>

          <div className="support-stat-dots" aria-label="Queue counters">
            <span><strong>{emailsQuery.data?.openCount ?? 0}</strong> open</span>
            <span className="is-danger"><strong>{emailsQuery.data?.humanQueueCount ?? 0}</strong> human</span>
            <span className="is-success"><strong>{emailsQuery.data?.llmHandledCount ?? 0}</strong> auto</span>
            <span><strong>{emailsQuery.data?.resolvedCount ?? 0}</strong> resolved</span>
          </div>
        </div>

        <div className="support-topbar-right">
          <span
            className="support-meta-dot"
            style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', fontSize: '11px', color: 'var(--muted)' }}
            title={`Delhivery: ${diag?.delhivery?.status === 'ok' ? `${diag.delhivery.latencyMs}ms` : 'offline'} · KwikEngage: ${diag?.kwikengage?.status || 'check'} · Sender: contact@youthnic.com`}
          >
            <span className="status-dot" style={{ background: diag?.delhivery?.status === 'ok' ? 'var(--tone-success-fg)' : 'var(--tone-warning-fg)' }} />
            <span>contact@youthnic.com</span>
          </span>
          <button
            type="button"
            className={`support-action-btn ${gmailStatus?.configured ? 'is-connected' : ''}`}
            onClick={() => setDeskSection('GMAIL')}
            title={gmailStatus?.configured ? `Connected: ${gmailStatus.connectedEmail}` : 'Connect support Gmail inbox'}
          >
            <GmailLogo size={13} />
            <span>{gmailStatus?.configured ? 'Connected' : 'Connect'}</span>
          </button>
          {gmailStatus?.configured && (
            <button
              type="button"
              className="support-action-btn"
              disabled={gmailSyncMutation.isPending}
              onClick={() => gmailSyncMutation.mutate(undefined)}
            >
              <Icon name="refresh" size={12} />
              <span>{gmailSyncMutation.isPending ? 'Syncing…' : 'Sync'}</span>
            </button>
          )}
          <button
            type="button"
            className="support-action-btn"
            onClick={() => setIsMetaModalOpen(true)}
            title="Configure Meta Muse LLM API"
          >
            <Icon name="settings" size={12} />
            <span>Muse</span>
          </button>
          <button
            type="button"
            className="support-action-btn"
            onClick={() => setIsSimulateModalOpen(true)}
          >
            <Icon name="plus" size={12} />
            <span>Test</span>
          </button>
        </div>
      </header>

      {deskSection !== 'INBOX' && (
        <div className="support-panel-scroll">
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
              Ticket numbers and the returns assistant are on by default. Order, delay, and refund status replies stay off until you turn them on. Automatic mail stops once a person replies or is assigned, skips backfill scans and bulk senders, and is capped at 5 per customer per day.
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

              <label className="support-rule-row" htmlFor="rule-auto-ack" style={{ cursor: 'pointer' }}>
                <div>
                  <div style={{ fontSize: '13.5px', fontWeight: 600, color: 'var(--ink)' }}>Send a ticket number for every new email</div>
                  <div style={{ fontSize: '12.5px', color: 'var(--muted)' }}>
                    Replies in the customer’s thread with a unique ticket number such as YN-00042.
                  </div>
                </div>
                <input
                  id="rule-auto-ack"
                  type="checkbox"
                  checked={automationDraft.autoAcknowledge}
                  onChange={(e) => setAutomationDraft((prev) => ({ ...prev, autoAcknowledge: e.target.checked }))}
                />
              </label>

              <label className="support-rule-row" htmlFor="rule-ai-returns" style={{ cursor: 'pointer' }}>
                <div>
                  <div style={{ fontSize: '13.5px', fontWeight: 600, color: 'var(--ink)' }}>AI returns and exchange assistant</div>
                  <div style={{ fontSize: '12.5px', color: 'var(--muted)' }}>
                    Asks why the customer wants to return, offers a free exchange for size or colour, and asks for photos of damage. Your team takes over from there.
                  </div>
                </div>
                <input
                  id="rule-ai-returns"
                  type="checkbox"
                  checked={automationDraft.aiReturnAssistant}
                  onChange={(e) => setAutomationDraft((prev) => ({ ...prev, aiReturnAssistant: e.target.checked }))}
                />
              </label>

              <label className="support-rule-row" htmlFor="rule-auto-create" style={{ cursor: 'pointer' }}>
                <div>
                  <div style={{ fontSize: '13.5px', fontWeight: 600, color: 'var(--ink)' }}>Create orders without a click</div>
                  <div style={{ fontSize: '12.5px', color: 'var(--muted)' }}>
                    Once the customer confirms by email, books the return or exchange, or sends a returned cash on delivery parcel again. Anything unclear or conflicting waits for your team.
                  </div>
                </div>
                <input
                  id="rule-auto-create"
                  type="checkbox"
                  checked={automationDraft.autoCreateOrders}
                  onChange={(e) => setAutomationDraft((prev) => ({ ...prev, autoCreateOrders: e.target.checked }))}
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
                    Two-way Gmail sync &amp; threaded send (<code>gmail.readonly</code>, <code>gmail.send</code>). All replies, auto-replies, and portal/tracking links send directly inside the Gmail thread (never Resend).
                  </p>
                </div>
              </div>
              <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
                <span className={`tone-chip ${gmailStatus?.configured ? 'tone-chip--success' : 'tone-chip--warning'}`}>
                  <span className="status-dot" />
                  <span>{gmailStatus?.configured ? 'Connected' : 'Not connected'}</span>
                </span>
                {gmailStatus?.configured && (
                  <span className={`tone-chip ${gmailStatus.canSend ? 'tone-chip--success' : 'tone-chip--warning'}`}>
                    <span className="status-dot" />
                    <span>{gmailStatus.canSend ? 'Send active' : 'Reconnect for send'}</span>
                  </span>
                )}
              </div>
            </div>

            {gmailStatus?.configured && gmailStatus.canSend === false && (
              <div style={{ fontSize: '12.5px', color: 'var(--tone-warning-fg)', background: 'var(--tone-warning-bg)', border: '1px solid var(--tone-warning-line)', borderRadius: 'var(--radius-md)', padding: '10px 14px', marginBottom: '16px' }}>
                This Gmail connection was authorized before send access was enabled. Click <strong>Reconnect Gmail</strong> below to grant <code>gmail.send</code> so replies and links go out inside the Gmail thread.
              </div>
            )}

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

        </div>
      )}

      {/* ─── Full-height 3-Pane Frappe Helpdesk Inbox ─────────────── */}
      {deskSection === 'INBOX' && (
        <div id="support-panel-inbox" role="tabpanel" aria-labelledby="support-tab-inbox" className="support-3pane">
          {/* Pane 1: Compact Ticket Queue */}
          <aside className="support-queue" aria-label="Ticket queue">
            <div className="support-queue-head">
              <div className="support-queue-search-row">
                <div className="support-queue-search">
                  <Icon name="search" size={13} />
                  <input
                    aria-label="Search support tickets by customer, email, order, or ticket number"
                    placeholder="Search name, order or ticket #…"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                  />
                </div>
                <button
                  type="button"
                  className="support-action-btn"
                  style={{ height: '30px', padding: '0 8px' }}
                  disabled={retriageMutation.isPending}
                  onClick={() => retriageMutation.mutate()}
                  title="Re-triage open tickets and refresh grounded drafts"
                  aria-label="Re-triage open tickets"
                >
                  <Icon name="refresh" size={12} />
                </button>
              </div>

              <div className="support-filter-strip" role="group" aria-label="Ticket filters">
                <button type="button" className={`support-filter-chip ${activeTab === 'ALL' ? 'is-active' : ''}`} onClick={() => setActiveTab('ALL')}>
                  All {emailsQuery.data?.total ?? 0}
                </button>
                <button type="button" className={`support-filter-chip is-danger ${activeTab === 'HUMAN' ? 'is-active' : ''}`} onClick={() => setActiveTab('HUMAN')}>
                  Human {emailsQuery.data?.humanQueueCount ?? 0}
                </button>
                <button type="button" className={`support-filter-chip ${activeTab === 'URGENT' ? 'is-active' : ''}`} onClick={() => setActiveTab('URGENT')}>
                  Urgent {emailsQuery.data?.urgentCount ?? 0}
                </button>
                <button type="button" className={`support-filter-chip ${activeTab === 'RETURNS' ? 'is-active' : ''}`} onClick={() => setActiveTab('RETURNS')}>
                  Returns {emailsQuery.data?.returnCount ?? 0}
                </button>
                <button type="button" className={`support-filter-chip ${activeTab === 'REFUNDS' ? 'is-active' : ''}`} onClick={() => setActiveTab('REFUNDS')}>
                  Refunds
                </button>
                <button type="button" className={`support-filter-chip ${activeTab === 'DELAYS' ? 'is-active' : ''}`} onClick={() => setActiveTab('DELAYS')}>
                  Delays
                </button>
                <button type="button" className={`support-filter-chip ${activeTab === 'RESOLVED' ? 'is-active' : ''}`} onClick={() => setActiveTab('RESOLVED')}>
                  Resolved
                </button>
                <button
                  type="button"
                  className={`support-filter-chip ${ticketScope === 'archive' ? 'is-active' : ''}`}
                  onClick={() => setTicketScope((prev) => (prev === 'master' ? 'archive' : 'master'))}
                  title="Master shows tickets from today onward; toggle for older archive"
                >
                  {ticketScope === 'archive' ? 'Archive' : 'Today+'}
                </button>
              </div>
            </div>

            <div className="support-queue-list">
              {emailsQuery.isLoading && <LoadingState label="Loading tickets…" />}
              {tickets.length === 0 && !emailsQuery.isLoading && (
                <div className="support-empty" style={{ padding: '28px 16px' }}>
                  <Icon name="mail" size={24} />
                  <div style={{ fontSize: '12.5px', fontWeight: 600, color: 'var(--ink)' }}>
                    {gmailStatus?.configured ? 'No matching tickets' : 'Inbox not connected'}
                  </div>
                  <div style={{ fontSize: '11.5px', lineHeight: 1.45 }}>
                    {gmailStatus?.configured
                      ? 'Scan last 7/30 days or switch to Archive to view older emails.'
                      : 'Connect Gmail or send a test inquiry to start.'}
                  </div>
                  {gmailStatus?.configured ? (
                    <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', justifyContent: 'center' }}>
                      <button type="button" className="support-action-btn" disabled={gmailSyncMutation.isPending} onClick={() => gmailSyncMutation.mutate(7)}>
                        Scan 7d
                      </button>
                      <button type="button" className="support-action-btn" disabled={gmailSyncMutation.isPending} onClick={() => gmailSyncMutation.mutate(30)}>
                        Scan 30d
                      </button>
                    </div>
                  ) : (
                    <button type="button" className="support-action-btn" onClick={() => setDeskSection('GMAIL')}>
                      Connect Gmail
                    </button>
                  )}
                </div>
              )}

              {tickets.map((ticket) => {
                const isSelected = selectedTicketId === ticket.id
                const isUrgent = ticket.urgency === 'URGENT'
                const priorityClass = isUrgent ? 'is-urgent' : ticket.urgency === 'HIGH' ? 'is-high' : 'is-normal'
                const statusBadge =
                  ticket.status === 'RESOLVED' || ticket.status === 'CLOSED'
                    ? 'is-success'
                    : ticket.status === 'REPLIED'
                      ? ''
                      : 'is-warning'
                return (
                  <button
                    key={ticket.id}
                    type="button"
                    onClick={() => setSelectedTicketId(ticket.id)}
                    className={`support-ticket-row ${isUrgent ? 'is-urgent' : ''} ${isSelected ? 'is-selected' : ''}`}
                  >
                    <div className="support-row-top">
                      <span className={`support-priority-dot ${priorityClass}`} aria-hidden="true" />
                      <span className="support-row-title">{ticket.displaySubject || ticket.subject}</span>
                      <span className="support-row-time">{compactTime(ticket.createdAt)}</span>
                    </div>
                    <div className="support-row-mid">
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {ticket.ticketNumber && <span className="mono">{ticket.ticketNumber} · </span>}
                        {ticket.fromName || ticket.fromEmail}
                      </span>
                      {ticket.shopifyOrderName && (
                        <span className="mono" style={{ color: 'var(--ink)', fontWeight: 600, fontSize: '10.5px' }}>
                          {ticket.shopifyOrderName}
                        </span>
                      )}
                    </div>
                    <div className="support-row-preview">
                      {ticket.issueSummary || ticket.cleanLatestText || ticket.bodyText}
                    </div>
                    <div className="support-row-foot">
                      <span className="support-badge-mini">{categoryLabel(ticket.category)}</span>
                      <span style={{ display: 'inline-flex', gap: '4px', alignItems: 'center' }}>
                        {ticket.llmHandled && <span className="support-badge-mini">LLM</span>}
                        {ticket.needsHuman && <span className="support-badge-mini is-danger">Review</span>}
                        <span className={`support-badge-mini ${statusBadge}`}>
                          {ticket.status === 'RESOLVED' ? 'Resolved' : ticket.status === 'REPLIED' ? 'Replied' : 'Open'}
                        </span>
                      </span>
                    </div>
                  </button>
                )
              })}
            </div>
          </aside>

          {/* Pane 2 & 3: Gmail Chat Box + Flat Resolution Sidebar */}
          <div style={{ height: '100%', minWidth: 0, minHeight: 0, overflow: 'hidden' }}>
            {/* Ticket workspace (Frappe Helpdesk-inspired 2-panel split) */}
            {activeTicket ? (
              <HelpdeskTicketView
                ticket={activeTicket}
                replyText={replyText}
                replySubject={replySubject}
                setReplyText={setReplyText}
                setReplySubject={setReplySubject}
                learnPatternToggle={learnPatternToggle}
                setLearnPatternToggle={setLearnPatternToggle}
                markResolvedToggle={markResolvedToggle}
                setMarkResolvedToggle={setMarkResolvedToggle}
                onSendReply={(e) => {
                  e.preventDefault()
                  replyMutation.mutate({
                    id: activeTicket.id,
                    replyText,
                    customSubject: replySubject,
                    fromEmail: senderEmail,
                    resolved: markResolvedToggle,
                    learnPattern: learnPatternToggle,
                  })
                }}
                sendingReply={replyMutation.isPending}
                onRebuildDraft={() => draftMutation.mutate(activeTicket.id)}
                rebuildingDraft={draftMutation.isPending}
                onReanalyze={handleReanalyzeWithMetaLlm}
                reanalyzing={isReanalyzing}
                onUpdateTicket={(patch) => updateTicketMutation.mutate({ id: activeTicket.id, patch })}
                onRunAction={(type) => actionMutation.mutate({ id: activeTicket.id, type })}
                runningAction={actionMutation.isPending ? actionMutation.variables.type : null}
                onAddComment={async (body) => {
                  await commentMutation.mutateAsync({ id: activeTicket.id, body })
                }}
                addingComment={commentMutation.isPending}
                onSendCodLink={(returnId) => codFormMutation.mutate({ ticketId: activeTicket.id, returnId, closeTicket: true })}
                sendingCodLink={codFormMutation.isPending}
                onOpenOrder={(orderId) => navigate(`/orders/${orderId}`)}
                onSelectTicket={(id) => setSelectedTicketId(id)}
                recentCustomerTickets={selectedEmailQuery.data?.recentCustomerTickets || []}
                customerMemory30d={selectedEmailQuery.data?.customerMemory30d}
                ticketMemory30d={selectedEmailQuery.data?.ticketMemory30d}
                gmailConnected={Boolean(gmailStatus?.configured)}
                gmailCanSend={gmailStatus?.canSend !== false}
                connectedEmail={gmailStatus?.connectedEmail || senderEmail}
                onOpenGmailSettings={() => setDeskSection('GMAIL')}
                onCopyCodLink={(link) => {
                  navigator.clipboard?.writeText(link)
                    .then(() => toast.toast('success', 'Refund link copied. Send it only to the phone or email on the order.'))
                    .catch(() => toast.toast('error', 'Could not copy link.'))
                }}
              />
            ) : (
              <Panel style={{ padding: '48px 24px' }}>
                <div className="support-empty">
                  <Icon name="mail" size={28} />
                  <h4 style={{ margin: '4px 0 0', fontSize: '15px', color: 'var(--ink)' }}>Select a master ticket</h4>
                  <p style={{ margin: 0, fontSize: '12.5px', maxWidth: '340px', lineHeight: 1.5 }}>
                    Choose a Shopify ticket on the left to view the email thread, internal notes, Muse LLM issue summary, order &amp; product details, and 30-day learning trace.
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
