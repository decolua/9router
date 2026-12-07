import { Inter } from "next/font/google";
import { GoogleAnalytics } from "@next/third-parties/google";
import "./globals.css";
import { ThemeProvider } from "@/shared/components/ThemeProvider";
import "@/lib/network/initOutboundProxy"; // Auto-initialize outbound proxy env
import "@/shared/services/bootstrap"; // Auto-run initializeApp (watchdog, auto-resume tunnel)
import { initConsoleLogCapture } from "@/lib/consoleLogBuffer";
import { RuntimeI18nProvider } from "@/i18n/RuntimeI18nProvider";

// Hook console immediately at module load time (server-side only, runs once)
initConsoleLogCapture();

const inter = Inter({
  subsets: ["latin"],
  variable: "--font-inter",
});

export const metadata = {
  title: "9Router - AI Infrastructure Management",
  description: "One endpoint for all your AI providers. Manage keys, monitor usage, and scale effortlessly.",
  icons: {
    icon: "/icon.png",
    apple: "/icon.png",
  },
};

export const viewport = {
  themeColor: "#0b0d12",
};

export default function RootLayout({ children }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        {/* Lock the Material You theme before first paint */}
        <script
          dangerouslySetInnerHTML={{
            __html: `var r=document.documentElement;r.classList.remove('dark','glass','brutalist','neobrutalism');r.classList.add('materialyou');`,
          }}
        />
        <script
          dangerouslySetInnerHTML={{
            /* Reveal icon glyphs once the icon font is usable. document.fonts.ready
               settles when font loading is idle, which is later and more reliable
               than a single load() callback (that one can resolve before the woff2
               is decoded). setTimeout is the backstop: icons must never stay at
               opacity 0 just because the font request was slow or failed. */
            __html: `var d=document,r=d.documentElement;r.classList.add('fonts-loading');var f=function(){r.classList.add('fonts-loaded');r.classList.remove('fonts-loading')};if(d.fonts&&d.fonts.ready){d.fonts.ready.then(f).catch(f);setTimeout(f,1500)}else{f()}`,
          }}
        />
        <script
          dangerouslySetInnerHTML={{
            /* Per-card dot field: hash each card's identity (provider id, heading or
               logo alt) into one of six seeded dot layouts, so no two cards repeat
               the same dot count or placement, and the spray covers the whole card
               instead of only the right edge. */
            __html: `(function(){var V=6;function H(s){s=s||"";var x=2166136261;for(var i=0;i<s.length;i++){x^=s.charCodeAt(i);x=Math.imul(x,16777619)}return x>>>0}function K(el,i){var t=el.getAttribute("data-provider-id")||el.getAttribute("data-id")||"";if(!t){var hd=el.querySelector("h1,h2,h3,h4,.font-semibold,.font-medium");t=hd&&hd.textContent||""}if(!t){var im=el.querySelector("img");t=(im&&(im.getAttribute("alt")||im.getAttribute("src")))||""}if(!t)t=(el.className||"")+":"+i;return t}function run(){var els=document.querySelectorAll('main .neo-panel, main [data-neo-card="true"], main .auth-card, main [class*="rounded-[var(--r-card)]"]');for(var i=0;i<els.length;i++){var el=els[i];if(el.getAttribute("data-dotv"))continue;var v=H(K(el,i))%V+1;el.setAttribute("data-dotv",v);el.style.setProperty("--crack","var(--crack-"+v+")")}}function boot(){run();if(document.body){try{new MutationObserver(function(){run()}).observe(document.body,{childList:true,subtree:true})}catch(e){}}setInterval(run,1200)}if(document.readyState==="loading"){document.addEventListener("DOMContentLoaded",boot)}else{boot()}window.addEventListener("load",run)})();`,
          }}
        />
      </head>
      <body className={`${inter.variable} font-sans antialiased`}>
        <ThemeProvider>
          <RuntimeI18nProvider>
            {children}
          </RuntimeI18nProvider>
        </ThemeProvider>
        <GoogleAnalytics gaId={"G-LC959F603F"} />
      </body>
    </html>
  );
}
