/** Crisp 4-color Gmail "M" mark for Connect Gmail controls. */
export function GmailLogo({ size = 18 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      style={{ display: 'block', flexShrink: 0 }}
    >
      <path d="M2 6.5V18a2 2 0 0 0 2 2h2.5v-8.4L12 15.7l5.5-4.1V20H20a2 2 0 0 0 2-2V6.5c0-1.6-1.8-2.5-3.1-1.5L12 10.2 5.1 5C3.8 4 2 4.9 2 6.5Z" fill="#EA4335" />
      <path d="M2 6.5V18a2 2 0 0 0 2 2h2.5v-8.4L2 8.2V6.5Z" fill="#4285F4" />
      <path d="M22 6.5V18a2 2 0 0 1-2 2h-2.5v-8.4L22 8.2V6.5Z" fill="#34A853" />
      <path d="M17.5 11.6V6.1L22 6.5V8.2l-4.5 3.4Z" fill="#FBBC04" />
      <path d="M6.5 11.6V6.1L2 6.5V8.2l4.5 3.4Z" fill="#C5221F" />
    </svg>
  )
}
