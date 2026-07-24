import type { Metadata } from 'next';
import { Fraunces, Source_Sans_3 } from 'next/font/google';
import './globals.css';

const fraunces = Fraunces({
  subsets: ['latin'],
  weight: ['500', '600', '700'],
  variable: '--font-fraunces',
  display: 'swap',
});

const sourceSans = Source_Sans_3({
  subsets: ['latin'],
  variable: '--font-source-sans',
  display: 'swap',
});

export const metadata: Metadata = {
  title: 'LectureCleaner — slides in, short review video out',
  description:
    'LectureCleaner turns a lecture slide deck into a short narrated review video, with an agent choosing the right length for the material.',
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
    <html lang="en" className={`${fraunces.variable} ${sourceSans.variable}`}>
      <body className={sourceSans.className}>{children}</body>
    </html>
  );
}
