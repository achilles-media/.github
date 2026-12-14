import type { ReactNode } from 'react'

export const metadata = { title: 'Next de exemplo' }

export default function Layout({ children }: { children: ReactNode }) {
  return (
    <html lang="pt-BR">
      <body>{children}</body>
    </html>
  )
}
