import type { Metadata, Viewport } from 'next';
import { Mona_Sans } from 'next/font/google';
import type { ReactNode } from 'react';
// GitHub's Primer design tokens, straight from the source: colours for light and dark mode,
// sizes, radii and type. The page's own CSS uses only these variables.
import '@primer/primitives/dist/css/base/size/size.css';
import '@primer/primitives/dist/css/base/typography/typography.css';
import '@primer/primitives/dist/css/functional/size/size.css';
import '@primer/primitives/dist/css/functional/size/border.css';
import '@primer/primitives/dist/css/functional/size/radius.css';
import '@primer/primitives/dist/css/functional/typography/typography.css';
import '@primer/primitives/dist/css/functional/themes/light.css';
import '@primer/primitives/dist/css/functional/themes/dark.css';
import './globals.css';

// Mona Sans is first in Primer's font stacks (SIL OFL); next/font self-hosts it.
const mona = Mona_Sans({ subsets: ['latin'], variable: '--font-mona', axes: ['wdth'] });

const description =
  'openCODE watches the GitHub repos you choose. Claude Code reads each new issue and pull request, then drafts a plan and a reply. Nothing is posted until you approve it.';

export const metadata: Metadata = {
  title: 'openCODE: every new issue arrives with a plan',
  description,
  openGraph: { title: 'openCODE', description, type: 'website' },
  twitter: { card: 'summary', title: 'openCODE', description },
};

export const viewport: Viewport = {
  colorScheme: 'light dark',
  themeColor: [
    { media: '(prefers-color-scheme: light)', color: '#ffffff' },
    { media: '(prefers-color-scheme: dark)', color: '#0d1117' },
  ],
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    // Primer's theme files key off these attributes; "auto" follows the system light/dark setting.
    <html
      lang="en"
      className={mona.variable}
      data-color-mode="auto"
      data-light-theme="light"
      data-dark-theme="dark"
    >
      <body>{children}</body>
    </html>
  );
}
