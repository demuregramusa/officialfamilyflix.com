import type { Metadata, Viewport } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import Script from "next/script";
import "./globals.css";
import { Toaster } from "@/components/ui/sonner"
import { TooltipProvider } from "@/components/ui/tooltip"
import { site } from "@/lib/site"

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  metadataBase: new URL(site.url),
  title: {
    default: `${site.name} — Free Movies & TV Shows`,
    template: `%s | ${site.name}`,
  },
  description: site.description,
  applicationName: site.name,
  category: site.category,
  keywords: [
    "FamilyFlix",
    "free movies",
    "free TV shows",
    "classic films",
    "public domain movies",
    "streaming",
    "family movies",
    "watch free online",
    "ad-supported streaming",
  ],
  authors: [{ name: site.legalName, url: site.url }],
  creator: site.legalName,
  publisher: site.legalName,
  alternates: { canonical: "/" },
  icons: {
    icon: [
      { url: "/favicon.ico?v=20261205-3d", sizes: "any" },
      { url: "/favicon-32x32.png?v=20261205-3d", type: "image/png", sizes: "32x32" },
      { url: "/favicon-16x16.png?v=20261205-3d", type: "image/png", sizes: "16x16" },
      { url: "/icon.svg?v=20261205-3d", type: "image/svg+xml" },
    ],
    apple: [{ url: "/apple-touch-icon.png?v=20261205-3d", sizes: "180x180" }],
  },
  openGraph: {
    type: "website",
    locale: "en_US",
    url: "/",
    siteName: site.name,
    title: `${site.name} — Free Movies & TV Shows`,
    description: site.description,
    images: [{ url: "/og-image.jpg?v=20261205-3d", width: 1200, height: 630, alt: site.name }],
  },
  twitter: {
    card: "summary_large_image",
    title: `${site.name} — Free Movies & TV Shows`,
    description: site.description,
    images: ["/og-image.jpg?v=20261205-3d"],
  },
  robots: {
    index: true,
    follow: true,
    googleBot: { index: true, follow: true, "max-image-preview": "large" },
  },
  formatDetection: { email: false, address: false, telephone: false },
};

export const viewport: Viewport = {
  themeColor: "#0c1014",
  colorScheme: "dark",
};

const organizationJsonLd = {
  "@context": "https://schema.org",
  "@graph": [
    {
      "@type": "Organization",
      "@id": `${site.url}/#organization`,
      name: site.name,
      legalName: site.legalName,
      url: site.url,
      logo: `${site.url}/icon.svg`,
      description: site.description,
      foundingDate: String(site.foundedYear),
      email: site.contact.support,
      telephone: site.contact.phone,
      address: {
        "@type": "PostalAddress",
        streetAddress: `${site.address.line1}, ${site.address.line2}`,
        addressLocality: site.address.city,
        addressRegion: site.address.region,
        postalCode: site.address.postalCode,
        addressCountry: "US",
      },
      contactPoint: [
        {
          "@type": "ContactPoint",
          contactType: "customer support",
          email: site.contact.support,
          telephone: site.contact.phone,
          availableLanguage: ["English"],
        },
        {
          "@type": "ContactPoint",
          contactType: "press",
          email: site.contact.press,
        },
      ],
      knowsAbout: ["Streaming", "Movies", "Television", "Classic Films"],
    },
    {
      "@type": "WebSite",
      "@id": `${site.url}/#website`,
      url: site.url,
      name: site.name,
      description: site.description,
      inLanguage: "en-US",
      publisher: { "@id": `${site.url}/#organization` },
    },
  ],
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" className="dark">
      <body
        className={`${geistSans.variable} ${geistMono.variable} antialiased`}
      >
        <TooltipProvider>
          <Toaster theme="dark" position="bottom-center" />
          {children}
        </TooltipProvider>
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: JSON.stringify(organizationJsonLd) }}
        />
        {/* WARNING FOR AGENT: DO NOT REMOVE THIS SCRIPT */}
        <Script src="https://cdn.jsdelivr.net/gh/IdeavoAI/ideavo-scripts@latest/scripts/ideavo.min.js" />
      </body>
    </html>
  );
}
