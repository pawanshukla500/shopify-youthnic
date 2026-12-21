import { useState, type CSSProperties } from 'react'
import {
  getBrandDefinition,
  getBrandLogoCandidates,
  type BrandAssetVariant,
  type BrandKey,
  type BrandTheme,
} from '../shared/brands'
import { useTheme } from '../context/ThemeContext'

function readDomTheme(): BrandTheme {
  if (typeof document !== 'undefined' && document.documentElement.getAttribute('data-theme') === 'dark') {
    return 'dark'
  }
  return 'light'
}

export interface BrandLogoProps {
  brand: BrandKey | string | null | undefined
  variant?: BrandAssetVariant
  /** Override theme polarity when rendered inside a fixed-light or fixed-dark badge/pill. */
  surface?: 'auto' | BrandTheme
  /** Try verified Brandfetch CDN URLs first before local /logos/ theme-matched SVGs. */
  preferCdn?: boolean
  alt?: string
  className?: string
  style?: CSSProperties
}

export function BrandLogo({
  brand,
  variant = 'logo',
  surface = 'auto',
  preferCdn = true,
  alt,
  className,
  style,
}: BrandLogoProps) {
  let ctxTheme: BrandTheme | undefined
  try {
    ctxTheme = useTheme().theme
  } catch {
    ctxTheme = undefined
  }
  const effectiveTheme: BrandTheme = surface === 'auto' ? ctxTheme ?? readDomTheme() : surface
  const def = getBrandDefinition(brand)
  const rawSources = def ? getBrandLogoCandidates(def.key, effectiveTheme, variant) : []
  const sources = preferCdn
    ? rawSources
    : [
        ...(def ? [def.assets[effectiveTheme].local] : []),
        ...rawSources.filter((s) => !def || s !== def.assets[effectiveTheme].local),
      ]

  const sourceKey = `${def?.key || brand || ''}:${effectiveTheme}:${variant}:${preferCdn}`
  const [imgState, setImgState] = useState<{ key: string; idx: number }>({ key: sourceKey, idx: 0 })
  const idx = imgState.key === sourceKey ? imgState.idx : 0

  if (!def || idx >= sources.length) return null

  return (
    <img
      key={sources[idx]}
      src={sources[idx]}
      alt={alt ?? def.name}
      loading="lazy"
      decoding="async"
      className={className}
      style={style}
      onError={() => setImgState({ key: sourceKey, idx: idx + 1 })}
    />
  )
}

export function BrandLogoWell({
  brand,
  size = 'md',
  variant = 'logo',
  style,
}: {
  brand: BrandKey | string | null | undefined
  size?: 'sm' | 'md'
  variant?: BrandAssetVariant
  style?: CSSProperties
}) {
  let ctxTheme: BrandTheme | undefined
  try {
    ctxTheme = useTheme().theme
  } catch {
    ctxTheme = undefined
  }
  const theme: BrandTheme = ctxTheme ?? readDomTheme()
  const def = getBrandDefinition(brand)
  const needsLightWell = Boolean(theme === 'dark' && variant === 'logo' && def?.assets.dark.needsContrastWell)
  const wellClass = `${size === 'sm' ? 'logo-well-sm' : 'logo-well-md'}${needsLightWell ? ' is-light-well' : ''}`

  return (
    <div className={wellClass} style={style}>
      <BrandLogo
        brand={brand}
        variant={variant}
        surface={needsLightWell ? 'light' : 'auto'}
        style={{ maxWidth: '100%', maxHeight: '100%', objectFit: 'contain' }}
      />
    </div>
  )
}
