import type { Metadata } from "next";
import Link from "next/link";
import { Geist, Geist_Mono } from "next/font/google";
import "./globals.css";

const geistSans = Geist({ variable: "--font-geist-sans", subsets: ["latin"] });
const geistMono = Geist_Mono({ variable: "--font-geist-mono", subsets: ["latin"] });

export const metadata: Metadata = {
  title: "Ask your QMS documents — RAG demo",
  description: "Grounded answers with citations over a set of sample ISO 9001-style SOPs. Next.js + pgvector + Gemini.",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en" className={`${geistSans.variable} ${geistMono.variable} h-full antialiased`}>
      <body className="min-h-full flex flex-col bg-stone-50 text-stone-900">
        <header className="border-b border-stone-200 bg-white">
          <nav className="mx-auto flex max-w-3xl items-center justify-between px-4 py-3 text-sm">
            <Link href="/" className="font-semibold tracking-tight">
              QMS&nbsp;Doc&nbsp;RAG
            </Link>
            <div className="flex gap-4 text-stone-600">
              <Link href="/" className="hover:text-stone-900">Ask</Link>
              <Link href="/documents" className="hover:text-stone-900">Documents</Link>
              <Link href="/stats" className="hover:text-stone-900">Stats</Link>
            </div>
          </nav>
        </header>
        <main className="mx-auto w-full max-w-3xl flex-1 px-4 py-8">{children}</main>
        <footer className="mx-auto w-full max-w-3xl px-4 py-6 text-xs text-stone-500">
          Demo over fictional sample documents. Answers come only from those documents and may still be wrong — check the cited source.
        </footer>
      </body>
    </html>
  );
}
