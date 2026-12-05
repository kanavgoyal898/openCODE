import type { Metadata, Viewport } from 'next';
import { Inter, JetBrains_Mono } from 'next/font/google';
import type { ReactNode } from 'react';
import './globals.css';

const sans = Inter({ subsets: ['latin'], variable: '--font-sans' });
const mono = JetBrains_Mono({ subsets: ['latin'], variable: '--font-mono' });

const description =
  'Watch the GitHub repos you care about. Claude Code triages every new issue and PR, writes a plan and drafts the comment, before you write a line of code. Draft-only, local, open source.';

export const metadata: Metadata = {
  title: 'openCODE: triage issues and PRs with Claude Code, before you write code',
  description,
  openGraph: { title: 'openCODE', description, type: 'website' },
  twitter: { card: 'summary', title: 'openCODE', description },
};

export const viewport: Viewport = { themeColor: '#0A0E1A', colorScheme: 'dark' };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className={`${sans.variable} ${mono.variable}`}>
      <body>{children}</body>
    </html>
  );
}
