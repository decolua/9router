"use client";
import { useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { useRouter } from "next/navigation";
import Image from "next/image";
export default function Navigation() {
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const router = useRouter();
  const links = [["Features", "#features"], ["How it works", "#how-it-works"]];
  return (
    <motion.nav data-nav initial={{ y: -72, opacity: 0 }} animate={{ y: 0, opacity: 1 }} transition={{ duration: 0.6, ease: [0.22, 1, 0.36, 1] }} className="fixed top-0 z-50 w-full border-b-2 border-[#191817] bg-[#f7f1e4] shadow-[0_3px_0_#191817]">
      <div className="mx-auto flex h-[4.5rem] max-w-7xl items-center justify-between px-5 md:px-8">
        <motion.button type="button" whileHover={{ scale: 1.03 }} whileTap={{ scale: 0.97 }} transition={{ type: "spring", stiffness: 400, damping: 22 }} className="flex items-center gap-3 bg-transparent p-0" onClick={() => router.push("/")} aria-label="Navigate to home">
          <Image src="/providers/v11/9router-logo.png" alt="" width={36} height={36} className="size-9 object-contain" priority unoptimized />
          <span className="text-xl font-black tracking-tight text-[#191817]">9Router<span className="ml-1 text-[#b83b26]">/</span></span>
        </motion.button>
        <div className="hidden items-center gap-7 md:flex">
          {links.map(([label, href]) => <a key={href} className="relative text-sm font-bold text-[#191817] hover:text-[#b83b26] after:absolute after:-bottom-1 after:left-0 after:h-0.5 after:w-0 after:bg-[#b83b26] after:transition-all after:duration-300 hover:after:w-full" href={href}>{label}</a>)}
          <a className="relative text-sm font-bold text-[#191817] hover:text-[#b83b26] after:absolute after:-bottom-1 after:left-0 after:h-0.5 after:w-0 after:bg-[#b83b26] after:transition-all after:duration-300 hover:after:w-full" href="https://github.com/serenhope/9router#readme" target="_blank" rel="noopener noreferrer">Docs ↗</a>
          <a className="border-b-2 border-[#191817] pb-1 text-sm font-bold text-[#191817] hover:text-[#b83b26]" href="https://github.com/serenhope/9router" target="_blank" rel="noopener noreferrer">GitHub</a>
        </div>
        <div className="flex items-center gap-3">
          <motion.button onClick={() => router.push("/dashboard")} whileHover={{ x: 2, y: 2 }} whileTap={{ scale: 0.97 }} transition={{ type: "spring", stiffness: 420, damping: 26 }} className="hidden h-11 items-center justify-center border-2 border-[#191817] bg-[#ff7657] px-5 text-sm font-extrabold text-[#191817] shadow-[4px_4px_0_#191817] sm:flex">Open dashboard <span className="ml-2">→</span></motion.button>
          <motion.button whileTap={{ scale: 0.9 }} className="flex size-10 items-center justify-center border-2 border-[#191817] bg-[#fffdf8] text-[#191817] shadow-[3px_3px_0_#191817] md:hidden" onClick={() => setMobileMenuOpen(!mobileMenuOpen)} aria-label={mobileMenuOpen ? "Close navigation menu" : "Open navigation menu"} aria-expanded={mobileMenuOpen}><span className="material-symbols-outlined">{mobileMenuOpen ? "cancel" : "segment"}</span></motion.button>
        </div>
      </div>
      <AnimatePresence initial={false}>
        {mobileMenuOpen && (
          <motion.div key="mobile-menu" className="overflow-hidden border-t-2 border-[#191817] bg-[#efe4d1] md:hidden" initial={{ height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.32, ease: [0.4, 0, 0.2, 1] }}>
            <div className="mx-auto flex max-w-7xl flex-col gap-4 p-6">
              {links.map(([label, href]) => <a key={href} className="border-b border-[#191817]/30 pb-3 text-sm font-bold text-[#191817]" href={href} onClick={() => setMobileMenuOpen(false)}>{label}</a>)}
              <a className="border-b border-[#191817]/30 pb-3 text-sm font-bold text-[#191817]" href="https://github.com/serenhope/9router#readme" target="_blank" rel="noopener noreferrer">Docs</a>
              <a className="border-b border-[#191817]/30 pb-3 text-sm font-bold text-[#191817]" href="https://github.com/serenhope/9router" target="_blank" rel="noopener noreferrer">GitHub</a>
              <button onClick={() => router.push("/dashboard")} className="h-11 border-2 border-[#191817] bg-[#ff7657] text-sm font-extrabold text-[#191817] shadow-[4px_4px_0_#191817]">Open dashboard →</button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </motion.nav>
  );
}
