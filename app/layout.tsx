import type { Metadata } from "next";
import { Cormorant_Garamond, Inter } from "next/font/google";
import "./globals.css";
import { AuthProvider } from "@/components/AuthProvider";
import { TaxonomyProvider } from "@/components/TaxonomyProvider";

const inter = Inter({ subsets: ["latin", "cyrillic"], display: "swap", variable: "--font-inter" });
const cormorant = Cormorant_Garamond({
  subsets: ["latin", "cyrillic"],
  weight: ["400", "500", "600", "700"],
  display: "swap",
  variable: "--font-cormorant",
});

export const metadata: Metadata = {
  title: "Kitapta — студенческий буккроссинг",
  description: "Kitapta — студенческая платформа для обмена книгами.",
  applicationName: "Kitapta",
  openGraph: {
    title: "Kitapta — студенческий буккроссинг",
    description: "Kitapta — студенческая платформа для обмена книгами.",
    siteName: "Kitapta",
    type: "website",
  },
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="ru" className={`${inter.variable} ${cormorant.variable}`}>
      <body className="min-h-screen font-sans">
        <AuthProvider>
          <TaxonomyProvider>{children}</TaxonomyProvider>
        </AuthProvider>
      </body>
    </html>
  );
}
