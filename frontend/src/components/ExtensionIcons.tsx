import { BrandLogo } from './BrandLogo'

function ExtLogoTile({
  brand,
  size = 18,
  preferCdn = true,
}: {
  brand: 'meta' | 'google-ads' | 'search-console'
  size?: number
  preferCdn?: boolean
}) {
  return (
    <span className="ext-icon-tile ext-brand-tile" style={{ width: size, height: size }} aria-hidden="true">
      <BrandLogo
        brand={brand}
        variant="icon"
        preferCdn={preferCdn}
        surface="light"
        style={{ width: '100%', height: '100%', objectFit: 'contain', borderRadius: 4, display: 'block' }}
      />
    </span>
  )
}

export function MetaAdsIcon({ size = 18 }: { size?: number }) {
  return <ExtLogoTile brand="meta" size={size} preferCdn />
}

export function GoogleAdsIcon({ size = 18 }: { size?: number }) {
  return <ExtLogoTile brand="google-ads" size={size} preferCdn={false} />
}

export function SearchConsoleIcon({ size = 18 }: { size?: number }) {
  return <ExtLogoTile brand="search-console" size={size} preferCdn={false} />
}
