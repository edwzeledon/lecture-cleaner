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
      <body className={atkinson.className}>{children}</body>
    </html>
  );
}
