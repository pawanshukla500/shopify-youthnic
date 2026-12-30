import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react'
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { getHealth, getOrdersCount, getSupportNeedsAttention, apiError } from '../shared/api'
import { DASHBOARD_SUMMARY_QUERY, ORDERS_LIST_QUERY, gqlRequest } from '../shared/graphql'
import { useAuth } from '../context/AuthContext'
import { useTheme } from '../context/ThemeContext'
import {
  SupportNeedsAttentionModal,
  dismissForToday,
  isDismissedToday,
} from './SupportNeedsAttentionModal'
import { MetaAdsIcon, GoogleAdsIcon, SearchConsoleIcon } from './ExtensionIcons'
import { Icon, ErrorBox, Modal, type IconName } from './UI'

interface NavItem {
  to: string
  label: string
  icon: IconName
  customIcon?: ReactNode
  end?: boolean
  hasPendingBadge?: boolean
  hasSupportBadge?: boolean
}

interface NavGroup {
  key: string
  label: string
  icon: IconName
  items: NavItem[]
}

const HOME_ITEM: NavItem = { to: '/', label: 'Home', icon: 'grid', end: true }

const NAV_GROUPS: NavGroup[] = [
  {
    key: 'Fulfillment',
    label: 'Fulfillment',
    icon: 'box',
    items: [
      { to: '/orders', label: 'Orders', icon: 'box', hasPendingBadge: true },
      { to: '/returns', label: 'Returns & exchanges', icon: 'return' },
      { to: '/tracking', label: 'Tracking', icon: 'route' },
      { to: '/leakage', label: 'Delivery leakage', icon: 'alert' },
    ],
  },
  {
    key: 'Catalog',
    label: 'Catalog',
    icon: 'tag',
    items: [
      { to: '/products', label: 'Products', icon: 'package' },
    ],
  },
  {
    key: 'Customer care',
    label: 'Customer care',
    icon: 'shield',
    items: [
      { to: '/support', label: 'Support desk', icon: 'message', hasSupportBadge: true },
      { to: '/communications', label: 'Emails & templates', icon: 'mail' },
    ],
  },
  {
    key: 'Finance',
    label: 'Finance & reporting',
    icon: 'rupee',
    items: [
      { to: '/remittance', label: 'Payments & payouts', icon: 'creditCard' },
      { to: '/accounts', label: 'Accounts & Tally', icon: 'rupee' },
      { to: '/analytics', label: 'Reports', icon: 'trending' },
      { to: '/tools', label: 'Shipping rates', icon: 'tool' },
    ],
  },
  {
    key: 'Extensions',
    label: 'Extensions',
    icon: 'zap',
    items: [
      { to: '/extensions/meta-ads', label: 'Meta Ads', icon: 'trending', customIcon: <MetaAdsIcon size={18} /> },
      { to: '/extensions/google-ads', label: 'Google Ads', icon: 'trending', customIcon: <GoogleAdsIcon size={18} /> },
      { to: '/extensions/search-console', label: 'Search Console', icon: 'search', customIcon: <SearchConsoleIcon size={18} /> },
      { to: '/workflows', label: 'Automations', icon: 'workflow' },
    ],
  },
]

const BOTTOM_NAV_ITEMS: NavItem[] = [
  { to: '/settings', label: 'Configuration', icon: 'settings' },
]

const ALL_NAV: NavItem[] = [
  HOME_ITEM,
  ...NAV_GROUPS.flatMap((g) => g.items),
  ...BOTTOM_NAV_ITEMS,
]

export function Layout() {
  const location = useLocation()
  const navigate = useNavigate()
  const { user, logout } = useAuth()
  const { theme, toggleTheme } = useTheme()
  const [navOpen, setNavOpen] = useState(false)
  const [collapsed, setCollapsed] = useState(() => {
    try {
      return localStorage.getItem('youthnic_sidebar_collapsed') === '1'
    } catch {
      return false
    }
  })
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>({
    Fulfillment: true,
    Catalog: false,
    'Customer care': true,
    Finance: false,
    Extensions: true,
  })
  const [navigatorOpen, setNavigatorOpen] = useState(false)
  const [navigatorQuery, setNavigatorQuery] = useState('')
  const [gqlOpen, setGqlOpen] = useState(false)
  const [gqlQuery, setGqlQuery] = useState(DASHBOARD_SUMMARY_QUERY.trim())
  const [gqlOutput, setGqlOutput] = useState('')
  const [gqlRunning, setGqlRunning] = useState(false)
  const [attentionModalOpen, setAttentionModalOpen] = useState(false)
  const [autoShownForDate, setAutoShownForDate] = useState<string | null>(null)

  const health = useQuery({ queryKey: ['health'], queryFn: getHealth, retry: false, refetchInterval: 60_000 })
  const pendingOrdersQuery = useQuery({
    queryKey: ['pending-count'],
    queryFn: () => getOrdersCount({ status: 'NEW' }),
    refetchInterval: 60_000,
    retry: false,
  })
  const attentionQuery = useQuery({
    queryKey: ['support-needs-attention'],
    queryFn: getSupportNeedsAttention,
    refetchInterval: 300_000,
    retry: false,
  })

  const pendingCount = pendingOrdersQuery.data ?? 0
  const humanCount = attentionQuery.data?.humanCount ?? 0

  useEffect(() => {
    const d = attentionQuery.data
    if (!d || !d.total || !Array.isArray(d.items) || d.items.length === 0) return
    if (autoShownForDate === d.dateKey) return
    if (isDismissedToday(d.dateKey)) return
    if (location.pathname.startsWith('/support')) return
    setAutoShownForDate(d.dateKey)
    setAttentionModalOpen(true)
  }, [attentionQuery.data, autoShownForDate, location.pathname])

  useEffect(() => {
    try {
      localStorage.setItem('youthnic_sidebar_collapsed', collapsed ? '1' : '0')
    } catch {
      // ignore storage quota errors
    }
  }, [collapsed])

  useEffect(() => {
    const activeGroup = NAV_GROUPS.find((g) => g.items.some((i) => location.pathname.startsWith(i.to)))
    if (activeGroup) {
      setOpenGroups((prev) => (prev[activeGroup.key] ? prev : { ...prev, [activeGroup.key]: true }))
    }
  }, [location.pathname])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null
      const typing =
        target?.tagName === 'INPUT' ||
        target?.tagName === 'TEXTAREA' ||
        target?.tagName === 'SELECT' ||
        Boolean(target?.isContentEditable)

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setNavigatorOpen((v) => !v)
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'b') {
        e.preventDefault()
        setCollapsed((v) => !v)
      } else if ((e.metaKey || e.ctrlKey) && e.key === "'") {
        e.preventDefault()
        setGqlOpen((v) => !v)
      } else if (e.key === '/' && !typing && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault()
        setNavigatorOpen(true)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  useEffect(() => {
    setNavOpen(false)
  }, [location.pathname])

  const navigatorMatches = useMemo(() => {
    const q = navigatorQuery.trim().toLowerCase()
    if (!q) return ALL_NAV
    return ALL_NAV.filter((item) => item.label.toLowerCase().includes(q) || item.to.toLowerCase().includes(q))
  }, [navigatorQuery])

  const handleNavigatorSubmit = (e: FormEvent) => {
    e.preventDefault()
    const q = navigatorQuery.trim()
    if (!q) return
    if (navigatorMatches.length === 1) {
      navigate(navigatorMatches[0].to)
    } else {
      navigate(`/orders?search=${encodeURIComponent(q)}`)
    }
    setNavigatorOpen(false)
    setNavigatorQuery('')
  }

  const runGraphql = async (e?: FormEvent) => {
    e?.preventDefault()
    setGqlRunning(true)
    try {
      const data = await gqlRequest(gqlQuery)
      setGqlOutput(JSON.stringify({ data }, null, 2))
    } catch (err: any) {
      setGqlOutput(JSON.stringify({ errors: [{ message: apiError(err) }] }, null, 2))
    } finally {
      setGqlRunning(false)
    }
  }

  const handleLogout = () => {
    logout()
    navigate('/login')
  }

  const current = ALL_NAV.find((item) => (item.end ? location.pathname === item.to : location.pathname.startsWith(item.to)))
  const isEdgePage = /^\/orders\/\d+/.test(location.pathname) || location.pathname.startsWith('/support')

  return (
    <div className={`app-shell theme-${theme}${collapsed ? ' sidebar-collapsed' : ''}${navOpen ? ' nav-open' : ''}`}>
      {navOpen && <button type="button" aria-label="Close menu" className="sidebar-backdrop" onClick={() => setNavOpen(false)} />}

      {/* Exact Saleor Dashboard Sidebar — scrollable nav + fixed non-overlapping footer */}
      <aside className="sidebar saleor-sidebar" aria-label="Primary sidebar">
        <div className="saleor-brand-row">
          <div className="brand-logo-wrap">
            <img src="/logos/youthnic-bag.png" alt="Youthnic" className="brand-logo-img" />
          </div>
          <strong className="brand-text saleor-brand-title">Youthnic Dashboard</strong>
          <button
            type="button"
            className="sidebar-collapse-btn"
            aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            title="Toggle sidebar (Ctrl+B)"
            onClick={() => setCollapsed((v) => !v)}
          >
            <Icon name="menu" size={14} />
          </button>
        </div>

        <nav className="saleor-root-nav" aria-label="Main navigation">
          <NavLink
            to={HOME_ITEM.to}
            end={HOME_ITEM.end}
            title={collapsed ? 'Home' : undefined}
            className={({ isActive }) => `saleor-nav-row ${isActive ? 'active' : ''}`}
          >
            <Icon name={HOME_ITEM.icon} size={16} />
            <span className="nav-item-label">Home</span>
          </NavLink>

          <button
            type="button"
            className="saleor-nav-row saleor-search-row"
            onClick={() => setNavigatorOpen(true)}
            title="Search pages, orders, or AWBs (/)"
          >
            <Icon name="search" size={16} />
            <span className="nav-item-label">Search</span>
            <span className="saleor-keycap">/</span>
          </button>

          <div className="saleor-groups-wrap">
            {NAV_GROUPS.map((group) => {
              const isOpen = openGroups[group.key] ?? false
              const groupHasActive = group.items.some((i) => location.pathname.startsWith(i.to))
              return (
                <div key={group.key} className="saleor-nav-group">
                  <button
                    type="button"
                    className={`saleor-group-btn ${groupHasActive ? 'has-active' : ''}`}
                    aria-expanded={isOpen}
                    title={collapsed ? group.label : undefined}
                    onClick={() => {
                      if (collapsed) {
                        navigate(group.items[0].to)
                        return
                      }
                      setOpenGroups((prev) => ({ ...prev, [group.key]: !isOpen }))
                    }}
                  >
                    <Icon name={group.icon} size={16} />
                    <span className="nav-item-label">{group.label}</span>
                    {!collapsed && group.key === 'Customer care' && humanCount > 0 && !isOpen && (
                      <span className="saleor-dot-alert" title={`${humanCount} tickets need human review`} />
                    )}
                    <span className={`saleor-chevron ${isOpen ? 'is-open' : ''}`} aria-hidden="true">
                      <Icon name="chevron" size={13} />
                    </span>
                  </button>

                  {isOpen && !collapsed && (
                    <div className="saleor-sub-list">
                      {group.items.map((item) => (
                        <NavLink
                          key={item.to}
                          to={item.to}
                          end={item.end}
                          className={({ isActive }) => `saleor-sub-item ${isActive ? 'active' : ''}`}
                        >
                          {item.customIcon}
                          <span className="nav-item-label">{item.label}</span>
                          {item.hasPendingBadge && pendingCount > 0 && (
                            <span className="nav-badge-pill" title={`${pendingCount} orders pending dispatch`}>
                              {pendingCount}
                            </span>
                          )}
                          {item.hasSupportBadge && humanCount > 0 && (
                            <span
                              className="nav-badge-pill is-alert"
                              title={`${humanCount} ticket(s) need human intervention`}
                            >
                              {humanCount}
                            </span>
                          )}
                        </NavLink>
                      ))}
                    </div>
                  )}
                </div>
              )
            })}
          </div>

          <div className="saleor-bottom-links">
            {BOTTOM_NAV_ITEMS.map((item) => (
              <NavLink
                key={item.to}
                to={item.to}
                title={collapsed ? item.label : undefined}
                className={({ isActive }) => `saleor-nav-row ${isActive ? 'active' : ''}`}
              >
                <Icon name={item.icon} size={16} />
                <span className="nav-item-label">{item.label}</span>
              </NavLink>
            ))}
          </div>
        </nav>

        {/* Clean pinned merchant footer — zero overlap, no redundant dev clutter */}
        <div className="saleor-sidebar-footer">
          <div className="saleor-footer-account">
            <button
              type="button"
              className="saleor-avatar-chip"
              title={`${user?.name || 'Operator'} (${user?.email || 'Admin'}) — click to sign out`}
              onClick={handleLogout}
            >
              <span className="user-profile-avatar">{user?.avatar || 'YN'}</span>
              <span className="user-profile-meta saleor-account-text">
                <strong>{user?.name || 'Operations Lead'}</strong>
                <span>Sign out</span>
              </span>
            </button>
            <button
              type="button"
              className="saleor-theme-icon-btn"
              onClick={toggleTheme}
              aria-label={`Switch to ${theme === 'light' ? 'Dark' : 'Light'} Mode`}
              title={`Switch to ${theme === 'light' ? 'Dark' : 'Light'} Mode`}
            >
              <Icon name={theme === 'light' ? 'moon' : 'sun'} size={14} />
            </button>
          </div>
        </div>
      </aside>

      <main className="main-content">
        <header className="topbar">
          <div className="breadcrumb">
            <button type="button" className="topbar-menu-btn" aria-label="Open navigation menu" onClick={() => setNavOpen((v) => !v)}>
              <Icon name="menu" size={18} />
            </button>
            <span>Youthnic</span>
            <span className="breadcrumb-slash">/</span>
            <strong>{location.pathname === '/reports' ? 'Reports' : current?.label ?? 'Console'}</strong>
          </div>
          <div className="topbar-actions" style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            {humanCount > 0 && (
              <button
                type="button"
                className="attention-topbar-pill"
                onClick={() => setAttentionModalOpen(true)}
                title="View escalated customer support tickets needing human review"
              >
                <Icon name="alert" size={12} />
                <span>{humanCount} needs human</span>
              </button>
            )}
            <button
              type="button"
              className="gql-indicator-pill"
              onClick={() => setGqlOpen(true)}
              title="Open GraphQL API Explorer (/graphql)"
            >
              <span className="gql-indicator-dot" />
              <span>GraphQL</span>
            </button>
            <button
              type="button"
              className="theme-toggle-topbar"
              onClick={toggleTheme}
              title={`Switch to ${theme === 'light' ? 'Dark' : 'Light'} Theme`}
            >
              <Icon name={theme === 'light' ? 'moon' : 'sun'} size={14} />
              <span>{theme === 'light' ? 'Dark' : 'Light'}</span>
            </button>
            <span className="topbar-date-label">
              {new Date().toLocaleDateString('en-IN', { month: 'short', day: 'numeric', year: 'numeric' })}
            </span>
          </div>
        </header>

        {health.isError && (
          <div className="offline-banner">
            <Icon name="alert" size={19} />
            <div>
              <strong>API server unavailable</strong>
              <span>Start the backend with <code>node dist/index.js</code> on port 3000, then refresh.</span>
            </div>
          </div>
        )}
        {health.isError && health.failureCount > 0 && (
          <div className="sr-only">
            <ErrorBox message={apiError(health.error)} />
          </div>
        )}
        <div className={`page-content${isEdgePage ? ' page-content-edge' : ''}`}>
          <Outlet />
        </div>
      </main>

      <SupportNeedsAttentionModal
        data={attentionQuery.data}
        isOpen={attentionModalOpen}
        onClose={() => setAttentionModalOpen(false)}
        onSnoozeToday={() => {
          if (attentionQuery.data?.dateKey) dismissForToday(attentionQuery.data.dateKey)
          setAttentionModalOpen(false)
        }}
      />

      <Modal
        isOpen={navigatorOpen}
        onClose={() => setNavigatorOpen(false)}
        title="Quick navigator"
        description="Jump to any page or press Enter to search orders."
        maxWidth={500}
      >
        <form onSubmit={handleNavigatorSubmit}>
          <input
            autoFocus
            aria-label="Search pages, order number, or AWB"
            placeholder="Type a page name, order #, or AWB…"
            value={navigatorQuery}
            onChange={(e) => setNavigatorQuery(e.target.value)}
            style={{ width: '100%', height: '40px', padding: '0 12px', borderRadius: '6px', border: '1px solid var(--border-strong)', background: 'var(--panel)', color: 'var(--ink)' }}
          />
        </form>
        <div className="navigator-list" aria-label="Navigation shortcuts">
          {navigatorMatches.map((item) => (
            <button
              key={item.to}
              type="button"
              className="navigator-row"
              onClick={() => {
                navigate(item.to)
                setNavigatorOpen(false)
                setNavigatorQuery('')
              }}
            >
              {item.customIcon || <Icon name={item.icon} size={15} />}
              <span>{item.label}</span>
              <span className="navigator-row-meta">{item.to}</span>
            </button>
          ))}
        </div>
      </Modal>

      <Modal
        isOpen={gqlOpen}
        onClose={() => setGqlOpen(false)}
        title="Youthnic GraphQL API (/graphql)"
        description="Authenticated GraphQL schema inspired by Saleor."
        maxWidth={680}
      >
        <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginBottom: '10px' }}>
          <button type="button" className="button button-secondary" style={{ height: '30px', fontSize: '12px' }} onClick={() => setGqlQuery(DASHBOARD_SUMMARY_QUERY.trim())}>
            dashboardSummary
          </button>
          <button type="button" className="button button-secondary" style={{ height: '30px', fontSize: '12px' }} onClick={() => setGqlQuery(ORDERS_LIST_QUERY.trim())}>
            orders
          </button>
        </div>
        <form onSubmit={runGraphql} style={{ display: 'grid', gap: '10px' }}>
          <textarea
            aria-label="GraphQL query"
            rows={8}
            value={gqlQuery}
            onChange={(e) => setGqlQuery(e.target.value)}
            style={{ fontFamily: 'var(--font-mono)', fontSize: '12px', padding: '10px', borderRadius: '6px', border: '1px solid var(--border-strong)', background: 'var(--surface-elevated)', color: 'var(--ink)' }}
          />
          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <button type="submit" className="button button-primary" disabled={gqlRunning}>
              {gqlRunning ? 'Running…' : 'Run query'}
            </button>
          </div>
          {gqlOutput && (
            <pre style={{ margin: 0, maxHeight: '240px', overflow: 'auto', padding: '10px', borderRadius: '6px', border: '1px solid var(--line)', background: 'var(--surface-elevated)', color: 'var(--ink)', fontSize: '11.5px' }}>
              {gqlOutput}
            </pre>
          )}
        </form>
      </Modal>
    </div>
  )
}
