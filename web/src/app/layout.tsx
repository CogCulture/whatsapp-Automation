import './globals.css';
import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'WAutomate - WhatsApp Automation Tool UI',
  description: 'Production-grade WhatsApp Web multi-device automation dashboard powered by Baileys & SQLite',
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
