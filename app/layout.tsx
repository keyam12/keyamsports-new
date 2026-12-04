
import "./globals.css";
import Header from "../components/Header";
import Footer from "../components/Footer";
import BreakingTicker from "../components/BreakingTicker";
import Script from "next/script";
import { Oswald } from "next/font/google";

const oswald = Oswald({ subsets: ["latin"], weight: ["500", "600", "700"], variable: "--font-display" });

const ADSENSE_CLIENT = process.env.NEXT_PUBLIC_ADSENSE_CLIENT || "";

export const metadata = {
  title: "KEYAM SPORTS",
  description: "Sports coverage with transparent AI assistance",
  metadataBase: new URL(process.env.NEXT_PUBLIC_SITE_URL || "https://keyamsports-new.vercel.app"),
  robots: { index: true, follow: true, googleBot: { "max-image-preview": "large" as const } },
  verification: { google: process.env.GOOGLE_SITE_VERIFICATION || undefined },
  openGraph: {
    title: "KEYAM SPORTS",
    description: "Sports coverage with transparent AI assistance",
    type: "website",
  },
  twitter: {
    card: "summary_large_image",
    title: "KEYAM SPORTS",
    description: "Sports coverage with transparent AI assistance",
  },
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={oswald.variable}>
      <body className="min-h-screen flex flex-col">
        {ADSENSE_CLIENT.startsWith("ca-pub-") && (
          <Script
            async
            src={`https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=${ADSENSE_CLIENT}`}
            crossOrigin="anonymous"
            strategy="afterInteractive"
          />
        )}
        <a href="#main-content" className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-[60] focus:rounded focus:bg-white focus:px-4 focus:py-3 focus:font-bold focus:text-primary">Skip to content</a>
        <Header />
        <BreakingTicker />
        <main id="main-content" tabIndex={-1} className="flex-1 max-w-6xl mx-auto p-6 w-full">{children}</main>
        <Footer />
      </body>
    </html>
  );
}
