import { useEffect, useMemo, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  apiError,
  getOrderPackingVideos,
  refreshOrderPackingVideoPlayback,
  syncOrderPackingVideos,
} from '../shared/api'
import { formatDate } from '../shared/lib'
import type { Order, PackingVideo } from '../shared/types'
import { Button, EmptyState, ErrorBox, Icon, LoadingState, Panel, PanelHeading, useToast } from './UI'

function formatDurationMs(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms) || ms <= 0) return '—'
  const totalSec = Math.round(ms / 1000)
  const mins = Math.floor(totalSec / 60)
  const secs = totalSec % 60
  return mins > 0 ? `${mins}m ${String(secs).padStart(2, '0')}s` : `${secs}s`
}

function formatBytes(bytes: number | null | undefined): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes <= 0) return '—'
  const mb = bytes / (1024 * 1024)
  return mb >= 1 ? `${mb.toFixed(1)} MB` : `${Math.round(bytes / 1024)} KB`
}

function isUrlNearExpiry(video: PackingVideo | null | undefined): boolean {
  if (!video?.playbackUrl) return true
  if (!video.playbackExpiresAt) return false
  const expMs = new Date(video.playbackExpiresAt).getTime()
  return !Number.isFinite(expMs) || expMs - Date.now() < 30_000
}

export function OrderPackingVideo({ order, active }: { order: Order; active: boolean }) {
  const toast = useToast()
  const queryClient = useQueryClient()
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const [selectedVideoId, setSelectedVideoId] = useState<number | null>(null)
  const [isPlaying, setIsPlaying] = useState(false)
  const [isPlayLoading, setIsPlayLoading] = useState(false)
  const [playbackError, setPlaybackError] = useState<string | null>(null)
  const autoRetriedIdRef = useRef<number | null>(null)

  const videosQuery = useQuery({
    queryKey: ['packing-videos', order.id],
    queryFn: () => getOrderPackingVideos(order.id),
    enabled: active,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  })

  const videos = useMemo(
    () => videosQuery.data?.videos ?? order.packingVideos ?? [],
    [videosQuery.data?.videos, order.packingVideos]
  )

  const activeVideo = useMemo(
    () => videos.find((v) => v.id === selectedVideoId) ?? videos[0] ?? null,
    [videos, selectedVideoId]
  )

  useEffect(() => {
    setIsPlaying(false)
    setPlaybackError(null)
  }, [activeVideo?.id, activeVideo?.playbackUrl])

  const syncMutation = useMutation({
    mutationFn: () => syncOrderPackingVideos(order.id),
    onSuccess: (res) => {
      queryClient.setQueryData(['packing-videos', order.id], res)
      queryClient.invalidateQueries({ queryKey: ['order', String(order.id)] })
      toast.toast(
        'success',
        res.videos.length
          ? `Synced ${res.videos.length} packing video${res.videos.length > 1 ? 's' : ''} from VMS.`
          : `No VMS packing video found yet for ${order.shopifyOrderName}.`
      )
    },
    onError: (err) => toast.toast('error', apiError(err)),
  })

  const refreshPlayback = async (video: PackingVideo): Promise<PackingVideo> => {
    const res = await refreshOrderPackingVideoPlayback(order.id, video.id)
    queryClient.setQueryData(['packing-videos', order.id], (prev: any) => {
      const list: PackingVideo[] = prev?.videos ?? videos
      return {
        success: true,
        configured: prev?.configured ?? true,
        videos: list.map((item) => (item.id === res.video.id ? res.video : item)),
      }
    })
    return res.video
  }

  const refreshMutation = useMutation({
    mutationFn: (video: PackingVideo) => refreshPlayback(video),
    onSuccess: () => {
      setPlaybackError(null)
      autoRetriedIdRef.current = null
      toast.toast('success', 'Playback link refreshed from VMS.')
    },
    onError: (err) => toast.toast('error', apiError(err)),
  })

  const handlePlay = async () => {
    if (!activeVideo) return
    setPlaybackError(null)
    const el = videoRef.current
    if (!el) return

    if (isPlaying && !el.paused) {
      el.pause()
      return
    }

    setIsPlayLoading(true)
    try {
      let targetUrl = activeVideo.playbackUrl
      if (isUrlNearExpiry(activeVideo)) {
        const refreshed = await refreshPlayback(activeVideo)
        targetUrl = refreshed.playbackUrl
      }
      if (!targetUrl) {
        throw new Error('No playable video link was returned by VMS yet.')
      }
      if (el.src !== targetUrl) {
        el.src = targetUrl
      }
      await el.play()
    } catch (err: any) {
      const msg = apiError(err)
      setPlaybackError(msg)
      toast.toast('error', msg)
    } finally {
      setIsPlayLoading(false)
    }
  }

  const handleVideoElementError = async () => {
    if (!activeVideo || autoRetriedIdRef.current === activeVideo.id) {
      setPlaybackError('Could not stream the video. Refresh the VMS link and try again.')
      return
    }
    autoRetriedIdRef.current = activeVideo.id
    try {
      const refreshed = await refreshPlayback(activeVideo)
      if (refreshed.playbackUrl && videoRef.current) {
        videoRef.current.src = refreshed.playbackUrl
      }
    } catch (err: any) {
      setPlaybackError(apiError(err))
    }
  }

  const configured = videosQuery.data?.configured ?? true

  return (
    <Panel>
      <PanelHeading
        eyebrow="VMS packing station"
        title="Packing video"
        action={
          <div className="packing-video-head-actions">
            <Button
              type="button"
              className="button-secondary"
              loading={syncMutation.isPending}
              disabled={syncMutation.isPending}
              onClick={() => syncMutation.mutate()}
            >
              <Icon name="refresh" size={14} />
              <span>Sync from VMS</span>
            </Button>
          </div>
        }
      />

      {videosQuery.isLoading && videos.length === 0 ? (
        <LoadingState label="Checking VMS for packing video…" />
      ) : videosQuery.isError && videos.length === 0 ? (
        <ErrorBox message={apiError(videosQuery.error)} />
      ) : !configured && videos.length === 0 ? (
        <EmptyState
          title="VMS is not configured"
          description="Set VMS_API_KEY and VMS_API_ENDPOINT_URL to fetch packing videos for orders."
          icon="video"
        />
      ) : !activeVideo ? (
        <div className="vms-empty-stage">
          <span className="vms-empty-badge"><span className="vms-standby-dot" aria-hidden="true" />VMS Station · Standby</span>
          <div className="vms-empty-center">
            <span className="vms-empty-icon" aria-hidden="true"><Icon name="video" size={22} /></span>
            <code className="vms-order-chip">{order.shopifyOrderName.replace(/^#/, '')}</code>
            <h3>No packing video recorded yet</h3>
            <p>No VMS recording matched order {order.shopifyOrderName.replace(/^#/, '')}. Videos appear automatically after packing at the VMS station.</p>
          </div>
        </div>
      ) : (
        <div className="packing-video-layout">
          {videosQuery.data?.syncError && (
            <ErrorBox message={`VMS sync warning: ${videosQuery.data.syncError}`} />
          )}

          {videos.length > 1 && (
            <div className="packing-video-switcher" role="group" aria-label="Recorded clips">
              {videos.map((clip, idx) => (
                <button
                  key={clip.id}
                  type="button"
                  className={`packing-video-clip-tab ${clip.id === activeVideo.id ? 'is-active' : ''}`}
                  onClick={() => setSelectedVideoId(clip.id)}
                >
                  <span>Clip {idx + 1}</span>
                  <small>{clip.stationId || formatDurationMs(clip.durationMs)}</small>
                </button>
              ))}
            </div>
          )}

          <div className="packing-video-player-card">
            <div className="packing-video-stage">
              <video
                ref={videoRef}
                key={activeVideo.id}
                src={activeVideo.playbackUrl || undefined}
                controls
                playsInline
                preload="metadata"
                aria-label={`Packing video preview for ${order.shopifyOrderName}`}
                onPlay={() => {
                  setIsPlaying(true)
                  setPlaybackError(null)
                }}
                onPause={() => setIsPlaying(false)}
                onEnded={() => setIsPlaying(false)}
                onError={handleVideoElementError}
              />
              {!isPlaying && (
                <button
                  type="button"
                  className="packing-video-overlay-play"
                  onClick={handlePlay}
                  disabled={isPlayLoading}
                  aria-label="Play packing video"
                >
                  <span className="packing-video-overlay-circle">
                    <Icon name="play" size={20} />
                  </span>
                  <span>{isPlayLoading ? 'Loading stream…' : 'Preview & Play Packing Video'}</span>
                </button>
              )}
            </div>

            <div className="packing-video-controls-bar">
              <div className="packing-video-controls-left">
                <Button
                  type="button"
                  className="button-primary"
                  loading={isPlayLoading}
                  disabled={isPlayLoading}
                  onClick={handlePlay}
                >
                  <Icon name="play" size={14} />
                  <span>{isPlaying ? 'Pause video' : 'Play video'}</span>
                </Button>
                <Button
                  type="button"
                  className="button-secondary"
                  loading={refreshMutation.isPending}
                  disabled={refreshMutation.isPending}
                  onClick={() => refreshMutation.mutate(activeVideo)}
                >
                  <Icon name="refresh" size={14} />
                  <span>Refresh link</span>
                </Button>
                {activeVideo.playbackUrl && (
                  <a
                    href={activeVideo.playbackUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="button button-secondary"
                  >
                    <Icon name="external" size={14} />
                    <span>Open stream</span>
                  </a>
                )}
              </div>
              <span className="packing-video-expiry">
                {activeVideo.playbackExpiresAt
                  ? `Signed link expires ${formatDate(activeVideo.playbackExpiresAt)}`
                  : 'Signed link stored'}
              </span>
            </div>
            {playbackError && <div className="packing-video-error">{playbackError}</div>}
          </div>

          <dl className="packing-video-meta-grid">
            <div>
              <dt>Mapped Order ID</dt>
              <dd className="mono">{activeVideo.vmsOrderId}</dd>
            </div>
            <div>
              <dt>Tracking AWB</dt>
              <dd className="mono">{activeVideo.trackingId || order.shipment?.waybillNumber || '—'}</dd>
            </div>
            <div>
              <dt>Packing station</dt>
              <dd>{activeVideo.stationId || '—'}</dd>
            </div>
            <div>
              <dt>Recorded at</dt>
              <dd>{formatDate(activeVideo.recordedAt || activeVideo.startedAt)}</dd>
            </div>
            <div>
              <dt>Duration & size</dt>
              <dd>
                {formatDurationMs(activeVideo.durationMs)} · {formatBytes(activeVideo.sizeBytes)}
              </dd>
            </div>
            <div>
              <dt>Quality & status</dt>
              <dd>
                {activeVideo.width && activeVideo.height
                  ? `${activeVideo.width}×${activeVideo.height}${activeVideo.fps ? ` @ ${activeVideo.fps}fps` : ''}`
                  : activeVideo.mimeType || 'video/mp4'}{' '}
                · {activeVideo.uploadStatus}
              </dd>
            </div>
            <div>
              <dt>VMS Video ID</dt>
              <dd className="mono">{activeVideo.vmsVideoId}</dd>
            </div>
            <div>
              <dt>Marketplace</dt>
              <dd>{activeVideo.marketplace || 'Shopify'}</dd>
            </div>
          </dl>
        </div>
      )}
    </Panel>
  )
}
