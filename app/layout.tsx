import type { Metadata } from 'next';
import { Bricolage_Grotesque, Atkinson_Hyperlegible } from 'next/font/google';
import './globals.css';

const bricolage = Bricolage_Grotesque({
  subsets: ['latin'],
  weight: ['600', '700', '800'],
  variable: '--font-bricolage',
  display: 'swap',
});

const atkinson = Atkinson_Hyperlegible({
  subsets: ['latin'],
  weight: ['400', '700'],
  variable: '--font-atkinson',
  display: 'swap',
});

export const metadata: Metadata = {
  title: 'LectureCleaner — slides in, short review video out',
  description:
    'LectureCleaner turns a lecture slide deck into a short narrated review video, with an agent choosing the right length for the material.',
  // Keep existing icon URLs while static bytes stay outside dev route scans.
  icons: { icon: [
    { url: '/favicon.ico?favicon.489baa54.ico', sizes: '64x64', type: 'image/x-icon' },
    { url: '/icon.svg?icon.52a8dd7b.svg', sizes: 'any', type: 'image/svg+xml' },
  ] },
  openGraph: {
    title: 'LectureCleaner — slides in, short review video out',
    description:
      'LectureCleaner turns a lecture slide deck into a short narrated review video, with an agent choosing the right length for the material.',
    type: 'website',
  },
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en" className={`${bricolage.variable} ${atkinson.variable}`}>
      <body className={atkinson.className}>
        <a
          href="#main"
          className="sr-only focus:not-sr-only focus:absolute focus:left-4 focus:top-4 focus:z-50 focus:rounded-lg focus:bg-surface focus:px-4 focus:py-2 focus:text-ink focus:outline-2 focus:outline-accent-2"
        >
          Skip to main content
        </a>
        {children}
      </body>
    </html>
  );
}
