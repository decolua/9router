import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { LogoMark } from "./components/Logo";

const WA_MAIN = "966554519414";
const GROUP_IMG =
  "https://images.pexels.com/photos/18996760/pexels-photo-18996760.jpeg?auto=compress&cs=tinysrgb&fit=crop&h=1000&w=750";

const waLink = (text: string) => `https://wa.me/${WA_MAIN}?text=${encodeURIComponent(text)}`;

/* ---------------------------------- icons --------------------------------- */

type IconProps = { className?: string };

function WhatsAppIcon({ className = "h-5 w-5" }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" className={className} aria-hidden>
      <path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 0 1-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 0 1-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 0 1 2.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0 0 12.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 0 0 5.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 0 0-3.48-8.413z" />
    </svg>
  );
}

function IconHotel({ className = "h-6 w-6" }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className={className}>
      <path d="M4 21V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v16" />
      <path d="M16 9h3a1 1 0 0 1 1 1v11" />
      <path d="M2 21h20" />
      <path d="M8 7h.01M11 7h.01M8 11h.01M11 11h.01M8 15h.01M11 15h.01" />
    </svg>
  );
}

function IconBus({ className = "h-6 w-6" }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className={className}>
      <path d="M5 4h14a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z" />
      <path d="M3 10h18" />
      <circle cx="7.5" cy="14" r="1.2" />
      <circle cx="16.5" cy="14" r="1.2" />
      <path d="M7 17v2M17 17v2" />
    </svg>
  );
}

function IconVisa({ className = "h-6 w-6" }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className={className}>
      <rect x="5" y="3" width="14" height="18" rx="2" />
      <circle cx="12" cy="10" r="3" />
      <path d="M9.5 16.5c.5-1.3 1.4-2 2.5-2s2 .7 2.5 2" />
    </svg>
  );
}

function IconPlane({ className = "h-6 w-6" }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" className={className}>
      <path d="M21.5 15.5v-2l-8.5-5V3.5a1.5 1.5 0 0 0-3 0v5L1.5 13.5v2l8.5-2.5v5L7 19.5V21l5-1.5 5 1.5v-1.5l-3-1.5v-5l8.5 2.5z" />
    </svg>
  );
}

function IconFood({ className = "h-6 w-6" }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className={className}>
      <path d="M4 17h16" />
      <path d="M5 17a7 7 0 0 1 14 0" />
      <path d="M12 10V8.5" />
      <circle cx="12" cy="7" r="1" />
      <path d="M3 20.5h18" />
    </svg>
  );
}

function IconShield({ className = "h-6 w-6" }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className={className}>
      <path d="M12 3l7 2.5V11c0 4.8-3 7.9-7 9.5C8 18.9 5 15.8 5 11V5.5z" />
      <path d="M9 11.5l2 2 4-4.5" />
    </svg>
  );
}

function IconChat({ className = "h-6 w-6" }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className={className}>
      <path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8z" />
    </svg>
  );
}

function IconFile({ className = "h-6 w-6" }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className={className}>
      <path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z" />
      <path d="M14 3v6h6" />
      <path d="M9 15l2 2 4-4" />
    </svg>
  );
}

function IconBed({ className = "h-6 w-6" }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className={className}>
      <path d="M3 18v-6a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v6" />
      <path d="M3 18h18" />
      <path d="M3 21v-3M21 21v-3" />
      <circle cx="7.5" cy="10" r="1.5" />
    </svg>
  );
}

function IconMoon({ className = "h-6 w-6" }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className={className}>
      <path d="M20 13.5A8.5 8.5 0 1 1 10.5 4a7 7 0 0 0 9.5 9.5z" />
      <path d="M17.5 3.5l.5 1.3 1.3.5-1.3.5-.5 1.3-.5-1.3-1.3-.5 1.3-.5z" fill="currentColor" stroke="none" />
    </svg>
  );
}

function IconCheck({ className = "h-5 w-5" }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" className={className}>
      <path d="M5 12.5l4.5 4.5L19 7.5" />
    </svg>
  );
}

function IconStar({ className = "h-4 w-4" }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" className={className}>
      <path d="M12 2.6l2.9 5.9 6.5.9-4.7 4.6 1.1 6.5L12 17.4l-5.8 3.1 1.1-6.5L2.6 9.4l6.5-.9z" />
    </svg>
  );
}

function IconArrow({ className = "h-4 w-4" }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={className}>
      <path d="M5 12h14M13 6l6 6-6 6" />
    </svg>
  );
}

function IconPhone({ className = "h-5 w-5" }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className={className}>
      <path d="M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2z" />
    </svg>
  );
}

function IconPin({ className = "h-5 w-5" }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className={className}>
      <path d="M12 21s7-5.5 7-11a7 7 0 1 0-14 0c0 5.5 7 11 7 11z" />
      <circle cx="12" cy="10" r="2.5" />
    </svg>
  );
}

function IconClock({ className = "h-5 w-5" }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className={className}>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </svg>
  );
}

function IconUsers({ className = "h-5 w-5" }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className={className}>
      <circle cx="9" cy="8" r="3.5" />
      <path d="M3 20c0-3.3 2.7-6 6-6s6 2.7 6 6" />
      <path d="M16 5a3.5 3.5 0 0 1 0 7M21 20c0-2.8-1.9-5.1-4.5-5.8" />
    </svg>
  );
}

/* ---------------------------------- data ---------------------------------- */

const services = [
  { icon: IconHotel, name: "Hotel Booking", desc: "Comfortable stays within walking distance of Masjid al-Haram and Masjid an-Nabawi." },
  { icon: IconBus, name: "Transport", desc: "Airport pick-ups, Makkah–Madina transfers and comfortable ziyarat rides." },
  { icon: IconVisa, name: "Visa Assistance", desc: "Complete guidance and processing for Umrah and Hajj visas, step by step." },
  { icon: IconPlane, name: "Tickets", desc: "Flights arranged around your dates, group size and budget." },
  { icon: IconFood, name: "Foods", desc: "Fresh, halal meals served on schedule for individuals and groups." },
  { icon: IconShield, name: "Complete Support", desc: "One trusted team for your entire Umrah or Hajj journey, from enquiry to return." },
];

const steps = [
  { icon: IconChat, title: "Send an Enquiry", desc: "Message us on WhatsApp — tell us your dates and group size." },
  { icon: IconFile, title: "Visa & Tickets", desc: "We arrange your visa processing and flights with complete guidance." },
  { icon: IconBed, title: "Hotels, Transport & Meals", desc: "Stay near the Haram with transfers and fresh meals arranged." },
  { icon: IconMoon, title: "Arrive & Worship", desc: "Our Makkah and Madina teams support you throughout your stay." },
];

const benefits = [
  { title: "Special Group Rates", desc: "Best prices for groups of 10 and above." },
  { title: "Dedicated Support Team", desc: "A personal coordinator for your group." },
  { title: "Customized Packages", desc: "Hotels, transport and meals tailored to you." },
  { title: "Flexible Itineraries", desc: "Dates and routes that suit your pilgrims." },
  { title: "Seamless Coordination", desc: "One point of contact, start to finish." },
];

const testimonials = [
  {
    quote: "Our hotel was a two-minute walk from the Haram. The team in Makkah checked on us every day — truly a blessed experience.",
    name: "Haji Abdul Karim",
    place: "Bangladesh",
    initials: "AK",
  },
  {
    quote: "From visa to meals, everything was arranged before we even landed. I recommend Sabr & Safar to every group leader.",
    name: "Umm Maryam",
    place: "Malaysia",
    initials: "UM",
  },
  {
    quote: "As a group leader of 40 pilgrims, their coordination made my job easy. Special rates and honest support throughout.",
    name: "Haji Farid Ahmed",
    place: "India",
    initials: "FA",
  },
];

const contacts = [
  { city: "Makkah", name: "Asifur Rahman", phone: "+966 55 451 9414", wa: "966554519414" },
  { city: "Madina", name: "Mustafizur Rahman", phone: "+966 55 161 6384", wa: "966551616384" },
];

const marqueeItems = [
  "Umrah",
  "Hajj",
  "Hotel Booking",
  "Visa Assistance",
  "Transport",
  "Tickets",
  "Food & Catering",
  "Complete Support",
];

const navLinks = [
  { label: "Services", href: "#services" },
  { label: "Journey", href: "#journey" },
  { label: "Group Leaders", href: "#groups" },
  { label: "Testimonials", href: "#testimonials" },
  { label: "Contact", href: "#contact" },
];

/* --------------------------------- helpers -------------------------------- */

function Reveal({
  children,
  className = "",
  delay = 0,
}: {
  children: ReactNode;
  className?: string;
  delay?: number;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const obs = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) {
          setVisible(true);
          obs.disconnect();
        }
      },
      { threshold: 0.15 }
    );
    obs.observe(el);
    return () => obs.disconnect();
  }, []);

  return (
    <div
      ref={ref}
      className={`reveal ${visible ? "is-visible" : ""} ${className}`}
      style={{ transitionDelay: `${delay}ms` }}
    >
      {children}
    </div>
  );
}

function Counter({ to, suffix = "" }: { to: number; suffix?: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const started = useRef(false);
  const [val, setVal] = useState(0);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const obs = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting && !started.current) {
          started.current = true;
          const start = performance.now();
          const duration = 1600;
          const tick = (now: number) => {
            const p = Math.min((now - start) / duration, 1);
            const eased = 1 - Math.pow(1 - p, 3);
            setVal(Math.round(to * eased));
            if (p < 1) requestAnimationFrame(tick);
          };
          requestAnimationFrame(tick);
          obs.disconnect();
        }
      },
      { threshold: 0.4 }
    );
    obs.observe(el);
    return () => obs.disconnect();
  }, [to]);

  return (
    <span ref={ref}>
      {val.toLocaleString()}
      {suffix}
    </span>
  );
}

function Ornament() {
  return (
    <div className="flex items-center justify-center gap-3" aria-hidden>
      <span className="h-px w-14 bg-gradient-to-r from-transparent to-gold" />
      <span className="inline-block h-2.5 w-2.5 rotate-45 bg-gold" />
      <span className="h-px w-14 bg-gradient-to-l from-transparent to-gold" />
    </div>
  );
}

function SectionHeading({
  eyebrow,
  title,
  sub,
  dark = false,
}: {
  eyebrow: string;
  title: string;
  sub?: string;
  dark?: boolean;
}) {
  return (
    <Reveal className="mb-14 text-center">
      <p className={`text-xs font-semibold uppercase tracking-[0.3em] ${dark ? "text-gold" : "text-gold-deep"}`}>
        {eyebrow}
      </p>
      <h2 className={`mt-3 font-display text-4xl font-bold sm:text-5xl ${dark ? "text-white" : "text-pine-950"}`}>
        {title}
      </h2>
      <div className="mt-5">
        <Ornament />
      </div>
      {sub && (
        <p className={`mx-auto mt-5 max-w-2xl text-lg ${dark ? "text-gold-light/70" : "text-pine-900/65"}`}>{sub}</p>
      )}
    </Reveal>
  );
}

/* ----------------------------------- app ----------------------------------- */

export default function App() {
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({
    name: "",
    phone: "",
    service: "Hotel Booking",
    people: "",
    message: "",
  });

  const update = (k: string, v: string) => setForm((f) => ({ ...f, [k]: v }));

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const text = [
      "Assalamu Alaikum — Sabr & Safar enquiry",
      `Name: ${form.name}`,
      `Phone: ${form.phone}`,
      `Service: ${form.service}`,
      form.people ? `Group size: ${form.people}` : "",
      form.message ? `Message: ${form.message}` : "",
    ]
      .filter(Boolean)
      .join("\n");
    window.open(waLink(text), "_blank");
  };

  const input =
    "w-full rounded-xl border border-sand bg-ivory px-4 py-3 text-pine-950 outline-none transition placeholder:text-pine-900/35 focus:border-gold focus:bg-white focus:ring-4 focus:ring-gold/20";
  const label = "mb-1.5 block text-sm font-semibold text-pine-900";

  return (
    <div id="top" className="min-h-screen overflow-x-hidden bg-ivory font-body text-pine-950 antialiased">
      {/* Top announcement bar */}
      <div className="bg-pine-950 text-gold-light/90">
        <div className="mx-auto flex max-w-6xl items-center justify-between gap-4 px-5 py-2 text-xs sm:text-sm">
          <p className="flex items-center gap-2">
            <IconMoon className="h-4 w-4 text-gold" />
            Assalamu Alaikum — Welcome to Sabr &amp; Safar
          </p>
          <div className="hidden items-center gap-5 sm:flex">
            <a href="https://wa.me/966554519414" target="_blank" rel="noreferrer" className="flex items-center gap-1.5 hover:text-gold">
              <IconPhone className="h-3.5 w-3.5" /> Makkah: +966 55 451 9414
            </a>
            <a href="https://wa.me/966551616384" target="_blank" rel="noreferrer" className="flex items-center gap-1.5 hover:text-gold">
              <IconPhone className="h-3.5 w-3.5" /> Madina: +966 55 161 6384
            </a>
          </div>
        </div>
      </div>

      {/* Navbar */}
      <header className="sticky top-0 z-50 border-b border-gold/25 bg-ivory/90 shadow-[0_1px_0_rgba(198,161,91,0.15)] backdrop-blur-md">
        <div className="mx-auto flex max-w-6xl items-center justify-between px-5 py-3">
          <a href="#top" className="flex items-center gap-3">
            <LogoMark className="h-12 w-auto" />
            <span className="leading-none">
              <span className="block font-display text-lg font-bold tracking-wide text-pine-900">SABR &amp; SAFAR</span>
              <span className="mt-0.5 block font-arabic text-base leading-tight text-gold-deep" dir="rtl">
                صبر وسفر
              </span>
            </span>
          </a>

          <nav className="hidden items-center gap-8 text-[15px] font-medium text-pine-900/80 lg:flex">
            {navLinks.map((l) => (
              <a
                key={l.href}
                href={l.href}
                className="relative transition after:absolute after:-bottom-1 after:left-0 after:h-px after:w-0 after:bg-gold after:transition-all hover:text-gold-deep hover:after:w-full"
              >
                {l.label}
              </a>
            ))}
          </nav>

          <div className="flex items-center gap-3">
            <a
              href={waLink("Assalamu Alaikum — Sabr & Safar")}
              target="_blank"
              rel="noreferrer"
              className="hidden items-center gap-2 rounded-full bg-pine-900 px-5 py-2.5 text-sm font-semibold text-white transition hover:bg-pine-800 sm:inline-flex"
            >
              <WhatsAppIcon className="h-4 w-4 text-green-400" />
              WhatsApp Us
            </a>
            <button
              className="rounded-lg p-2 text-pine-900 lg:hidden"
              aria-label="Toggle menu"
              onClick={() => setOpen(!open)}
            >
              <svg width="24" height="24" fill="none" stroke="currentColor" strokeWidth="2" viewBox="0 0 24 24">
                <path d={open ? "M6 6l12 12M18 6L6 18" : "M4 7h16M4 12h16M4 17h16"} strokeLinecap="round" />
              </svg>
            </button>
          </div>
        </div>

        {open && (
          <nav className="flex flex-col border-t border-gold/20 bg-ivory px-5 py-4 lg:hidden">
            {navLinks.map((l) => (
              <a
                key={l.href}
                href={l.href}
                onClick={() => setOpen(false)}
                className="border-b border-sand/60 py-3 font-medium text-pine-900 last:border-0 hover:text-gold-deep"
              >
                {l.label}
              </a>
            ))}
          </nav>
        )}
      </header>

      {/* Hero */}
      <section className="pattern-star relative overflow-hidden">
        <div className="pointer-events-none absolute -right-40 -top-40 h-[500px] w-[500px] rounded-full bg-gold/20 blur-3xl" />
        <div className="pointer-events-none absolute -bottom-40 -left-40 h-[400px] w-[400px] rounded-full bg-sage-light/60 blur-3xl" />

        <div className="relative mx-auto grid max-w-6xl items-center gap-14 px-5 py-16 lg:grid-cols-2 lg:py-24">
          {/* Left — copy */}
          <div>
            <Reveal>
              <p className="inline-flex items-center gap-2.5 rounded-full border border-gold/50 bg-white/60 px-4 py-1.5 text-xs font-semibold uppercase tracking-[0.18em] text-gold-deep">
                <span className="inline-block h-1.5 w-1.5 rotate-45 bg-gold" />
                Umrah · Hajj · Travel Services
              </p>
            </Reveal>

            <Reveal delay={100}>
              <h1 className="mt-6 font-display text-5xl font-bold leading-[1.05] text-pine-950 sm:text-6xl xl:text-7xl">
                Your Sacred Journey,
                <span className="block bg-gradient-to-r from-gold-deep via-gold to-gold-deep bg-clip-text italic text-transparent">
                  Our Responsibility.
                </span>
              </h1>
            </Reveal>

            <Reveal delay={200}>
              <p className="mt-6 max-w-xl text-lg leading-relaxed text-pine-900/70">
                Hotels near the Haram, visas, flights, transport and meals — everything for your Umrah and Hajj,
                handled by our local teams in Makkah and Madina.
              </p>
            </Reveal>

            <Reveal delay={300}>
              <p className="mt-7 inline-flex items-center gap-3 rounded-full bg-pine-900 px-6 py-3 font-display text-base italic text-gold-light shadow-lg shadow-pine-900/20 sm:text-lg">
                <IconMoon className="h-5 w-5 shrink-0 text-gold" />
                Be Patient… Peace will come from Allah in time!
              </p>
            </Reveal>

            <Reveal delay={400}>
              <div className="mt-9 flex flex-col gap-3 sm:flex-row">
                <a
                  href={waLink("Assalamu Alaikum — Sabr & Safar")}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center justify-center gap-2 rounded-full bg-[#25D366] px-7 py-3.5 font-semibold text-white shadow-lg shadow-green-600/25 transition hover:brightness-110"
                >
                  <WhatsAppIcon className="h-5 w-5" />
                  Message us on WhatsApp
                </a>
                <a
                  href="#services"
                  className="inline-flex items-center justify-center gap-2 rounded-full border-2 border-pine-900 px-7 py-3.5 font-semibold text-pine-900 transition hover:bg-pine-900 hover:text-white"
                >
                  Explore Services
                  <IconArrow className="h-4 w-4" />
                </a>
              </div>
            </Reveal>

            <Reveal delay={500}>
              <div className="mt-10 flex flex-wrap items-center gap-x-6 gap-y-3 text-sm text-pine-900/70">
                <span className="flex items-center gap-2">
                  <span className="flex text-gold">
                    {Array.from({ length: 5 }).map((_, i) => (
                      <IconStar key={i} className="h-4 w-4" />
                    ))}
                  </span>
                  <strong className="text-pine-950">4.9</strong> — Loved by 10,000+ pilgrims
                </span>
                <span className="hidden h-4 w-px bg-gold/50 sm:block" />
                <span className="flex items-center gap-2">
                  <IconPin className="h-4 w-4 text-gold-deep" />
                  On-ground teams in Makkah &amp; Madina
                </span>
              </div>
            </Reveal>
          </div>

          {/* Right — logo on the side */}
          <Reveal delay={250} className="relative">
            <div className="relative mx-auto w-full max-w-md lg:max-w-lg">
              <div className="animate-spin-slow absolute -inset-4 rounded-full border-2 border-dashed border-gold/40" />
              <div className="absolute inset-6 rounded-full bg-gradient-to-br from-cream to-sand" />

              <LogoMark className="animate-floaty relative w-full drop-shadow-2xl" />

              {/* floating badges */}
              <div className="animate-floaty absolute -left-2 top-14 flex items-center gap-3 rounded-2xl border border-sand bg-white px-4 py-3 shadow-xl sm:-left-8">
                <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-pine-900 text-gold-light">
                  <IconHotel className="h-5 w-5" />
                </span>
                <span>
                  <span className="block text-sm font-semibold text-pine-950">Hotels near Haram</span>
                  <span className="block text-xs text-pine-900/55">Makkah &amp; Madina</span>
                </span>
              </div>

              <div
                className="animate-floaty absolute -right-2 top-6 flex items-center gap-3 rounded-2xl border border-sand bg-white px-4 py-3 shadow-xl sm:-right-6"
                style={{ animationDelay: "1.4s" }}
              >
                <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-pine-900 text-gold-light">
                  <IconVisa className="h-5 w-5" />
                </span>
                <span>
                  <span className="block text-sm font-semibold text-pine-950">Visa Assistance</span>
                  <span className="block text-xs text-pine-900/55">Fast &amp; guided</span>
                </span>
              </div>

              <div
                className="animate-floaty absolute -right-2 bottom-8 flex items-center gap-3 rounded-2xl bg-pine-900 px-4 py-3 text-white shadow-xl sm:-right-8"
                style={{ animationDelay: "2.6s" }}
              >
                <span className="flex h-10 w-10 items-center justify-center rounded-full bg-gold text-pine-950">
                  <IconCheck className="h-5 w-5" />
                </span>
                <span>
                  <span className="block text-sm font-semibold">24/7 On-ground Support</span>
                  <span className="block text-xs text-gold-light/70">Always here for you</span>
                </span>
              </div>
            </div>
          </Reveal>
        </div>
      </section>

      {/* Marquee ribbon */}
      <div className="overflow-hidden border-y border-gold/30 bg-pine-950 py-4">
        <div className="animate-marquee flex w-max items-center">
          {[...marqueeItems, ...marqueeItems].map((item, i) => (
            <span
              key={i}
              className="mx-7 flex items-center gap-14 font-display text-sm tracking-[0.3em] text-gold-light"
            >
              {item.toUpperCase()}
              <span className="inline-block h-2 w-2 rotate-45 bg-gold" />
            </span>
          ))}
        </div>
      </div>

      {/* Services */}
      <section id="services" className="relative py-20 sm:py-28">
        <div className="mx-auto max-w-6xl px-5">
          <SectionHeading
            eyebrow="What We Do"
            title="Our Services"
            sub="Everything you need for a blessed journey — arranged with care by our teams in Makkah and Madina."
          />

          <div className="grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
            {services.map((s, i) => (
              <Reveal key={s.name} delay={i * 80}>
                <div className="group relative h-full overflow-hidden rounded-3xl border border-sand bg-white p-8 transition duration-300 hover:-translate-y-2 hover:border-gold/60 hover:shadow-2xl hover:shadow-pine-900/10">
                  <span className="absolute -right-2 -top-5 font-display text-7xl font-bold text-cream transition group-hover:text-sand">
                    0{i + 1}
                  </span>
                  <div className="relative flex h-14 w-14 items-center justify-center rounded-2xl bg-pine-900 text-gold-light ring-4 ring-gold/20 transition group-hover:scale-110 group-hover:bg-pine-800">
                    <s.icon className="h-7 w-7" />
                  </div>
                  <h3 className="relative mt-6 font-display text-2xl font-semibold text-pine-950">{s.name}</h3>
                  <p className="relative mt-2 leading-relaxed text-pine-900/65">{s.desc}</p>
                  <a
                    href="#contact"
                    className="relative mt-5 inline-flex items-center gap-2 font-semibold text-gold-deep"
                  >
                    Enquire
                    <IconArrow className="h-4 w-4 transition group-hover:translate-x-1" />
                  </a>
                </div>
              </Reveal>
            ))}
          </div>
        </div>
      </section>

      {/* Stats band */}
      <section className="pattern-star-light relative bg-pine-950 py-16">
        <div className="mx-auto grid max-w-6xl grid-cols-2 gap-10 px-5 text-center lg:grid-cols-4">
          {[
            { to: 10000, suffix: "+", label: "Pilgrims Served" },
            { to: 15, suffix: "+", label: "Years of Experience" },
            { to: 24, suffix: "/7", label: "On-Ground Support" },
            { to: 2, suffix: "", label: "Holy Cities — Makkah & Madina" },
          ].map((s) => (
            <Reveal key={s.label}>
              <p className="font-display text-5xl font-bold text-gold">
                <Counter to={s.to} suffix={s.suffix} />
              </p>
              <p className="mt-2 text-sm uppercase tracking-[0.2em] text-gold-light/70">{s.label}</p>
            </Reveal>
          ))}
        </div>
      </section>

      {/* Journey steps */}
      <section id="journey" className="py-20 sm:py-28">
        <div className="mx-auto max-w-6xl px-5">
          <SectionHeading
            eyebrow="Simple &amp; Blessed"
            title="How Your Journey Works"
            sub="From your first message to your arrival in the holy cities — we handle the details."
          />

          <div className="relative grid gap-10 md:grid-cols-2 lg:grid-cols-4">
            <div className="absolute left-[12%] right-[12%] top-10 hidden border-t-2 border-dashed border-gold/50 lg:block" />
            {steps.map((s, i) => (
              <Reveal key={s.title} delay={i * 120} className="relative text-center">
                <div className="relative mx-auto flex h-20 w-20 items-center justify-center rounded-full border-2 border-gold/60 bg-white text-pine-900 shadow-lg">
                  <s.icon className="h-8 w-8" />
                  <span className="absolute -right-2 -top-2 flex h-8 w-8 items-center justify-center rounded-full bg-gold font-display text-sm font-bold text-pine-950">
                    {i + 1}
                  </span>
                </div>
                <h3 className="mt-5 font-display text-xl font-semibold text-pine-950">{s.title}</h3>
                <p className="mx-auto mt-2 max-w-[16rem] text-sm leading-relaxed text-pine-900/65">{s.desc}</p>
              </Reveal>
            ))}
          </div>
        </div>
      </section>

      {/* Group leaders */}
      <section id="groups" className="pattern-star-light relative overflow-hidden bg-pine-950 py-20 sm:py-28">
        <div className="pointer-events-none absolute -left-32 top-0 h-96 w-96 rounded-full bg-gold/10 blur-3xl" />
        <div className="relative mx-auto grid max-w-6xl items-center gap-14 px-5 lg:grid-cols-2">
          {/* Arch image */}
          <Reveal className="relative">
            <div className="relative mx-auto max-w-sm">
              <div className="overflow-hidden rounded-b-[2rem] rounded-t-[12rem] border-4 border-gold/50 shadow-2xl">
                <img
                  src={GROUP_IMG}
                  alt="Pilgrims performing Tawaf around the Kaaba"
                  className="h-[480px] w-full object-cover"
                  loading="lazy"
                />
              </div>
              <div className="absolute -right-4 bottom-10 flex items-center gap-3 rounded-2xl bg-white px-4 py-3 shadow-xl">
                <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-pine-900 text-gold-light">
                  <IconUsers className="h-5 w-5" />
                </span>
                <span>
                  <span className="block text-sm font-semibold text-pine-950">Special Group Rates</span>
                  <span className="block text-xs text-pine-900/55">For leaders &amp; groups</span>
                </span>
              </div>
            </div>
          </Reveal>

          {/* Copy */}
          <div>
            <Reveal>
              <p className="text-xs font-semibold uppercase tracking-[0.3em] text-gold">For Group Leaders</p>
              <h2 className="mt-3 font-display text-4xl font-bold text-white sm:text-5xl">
                Group Leaders — Special Support
              </h2>
              <p className="mt-4 max-w-lg text-lg text-gold-light/70">
                Plan your group journey with us and enjoy exclusive benefits designed for leaders and their pilgrims.
              </p>
            </Reveal>

            <ul className="mt-8 space-y-4">
              {benefits.map((b, i) => (
                <Reveal key={b.title} delay={i * 80}>
                  <li className="flex items-start gap-4 rounded-2xl border border-gold/20 bg-white/5 px-5 py-4 backdrop-blur transition hover:border-gold/40">
                    <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-gold/15 text-gold ring-1 ring-gold/40">
                      <IconCheck className="h-4 w-4" />
                    </span>
                    <span>
                      <span className="block font-semibold text-white">{b.title}</span>
                      <span className="block text-sm text-gold-light/60">{b.desc}</span>
                    </span>
                  </li>
                </Reveal>
              ))}
            </ul>

            <Reveal delay={400}>
              <a
                href={waLink("Assalamu Alaikum — I lead a group and would like special group rates.")}
                target="_blank"
                rel="noreferrer"
                className="mt-9 inline-flex items-center gap-2 rounded-full bg-gold px-7 py-3.5 font-semibold text-pine-950 transition hover:bg-gold-light"
              >
                <WhatsAppIcon className="h-5 w-5" />
                Plan My Group Journey
              </a>
            </Reveal>
          </div>
        </div>
      </section>

      {/* Testimonials */}
      <section id="testimonials" className="bg-cream/60 py-20 sm:py-28">
        <div className="mx-auto max-w-6xl px-5">
          <SectionHeading
            eyebrow="Words of Our Pilgrims"
            title="Loved by Pilgrims Worldwide"
            sub="Alhamdulillah — here is what our guests say about their journeys with us."
          />

          <div className="grid gap-6 md:grid-cols-3">
            {testimonials.map((t, i) => (
              <Reveal key={t.name} delay={i * 100}>
                <figure className="relative h-full rounded-3xl border border-sand bg-white p-8 shadow-sm transition duration-300 hover:-translate-y-2 hover:shadow-xl">
                  <span className="absolute right-6 top-3 font-display text-7xl leading-none text-gold/25">&rdquo;</span>
                  <div className="flex gap-1 text-gold">
                    {Array.from({ length: 5 }).map((_, j) => (
                      <IconStar key={j} className="h-4 w-4" />
                    ))}
                  </div>
                  <blockquote className="mt-4 font-display text-lg italic leading-relaxed text-pine-900/85">
                    {t.quote}
                  </blockquote>
                  <figcaption className="mt-6 flex items-center gap-3">
                    <span className="flex h-11 w-11 items-center justify-center rounded-full bg-pine-900 font-display text-sm font-bold text-gold-light">
                      {t.initials}
                    </span>
                    <span>
                      <span className="block font-semibold text-pine-950">{t.name}</span>
                      <span className="block text-sm text-pine-900/55">{t.place}</span>
                    </span>
                  </figcaption>
                </figure>
              </Reveal>
            ))}
          </div>
        </div>
      </section>

      {/* Contact */}
      <section id="contact" className="pattern-star relative py-20 sm:py-28">
        <div className="mx-auto max-w-6xl px-5">
          <SectionHeading
            eyebrow="Get in Touch"
            title="Send Us an Enquiry"
            sub="Fill the form and your enquiry will open in WhatsApp — or message our teams directly."
          />

          <div className="grid gap-8 lg:grid-cols-5">
            {/* Form */}
            <Reveal className="lg:col-span-3">
              <form
                onSubmit={submit}
                className="h-full rounded-3xl border border-sand bg-white p-6 shadow-xl shadow-pine-900/5 sm:p-10"
              >
                <div className="grid gap-5 sm:grid-cols-2">
                  <div>
                    <label htmlFor="name" className={label}>
                      Your Name
                    </label>
                    <input
                      id="name"
                      required
                      className={input}
                      placeholder="e.g. Abdullah Rahman"
                      value={form.name}
                      onChange={(e) => update("name", e.target.value)}
                    />
                  </div>
                  <div>
                    <label htmlFor="phone" className={label}>
                      Phone / WhatsApp
                    </label>
                    <input
                      id="phone"
                      required
                      className={input}
                      placeholder="+880 1XXX-XXXXXX"
                      value={form.phone}
                      onChange={(e) => update("phone", e.target.value)}
                    />
                  </div>
                  <div>
                    <label htmlFor="service" className={label}>
                      Service Needed
                    </label>
                    <select
                      id="service"
                      className={input}
                      value={form.service}
                      onChange={(e) => update("service", e.target.value)}
                    >
                      {services.map((s) => (
                        <option key={s.name}>{s.name}</option>
                      ))}
                      <option>Group Package</option>
                    </select>
                  </div>
                  <div>
                    <label htmlFor="people" className={label}>
                      Number of Travellers
                    </label>
                    <input
                      id="people"
                      className={input}
                      placeholder="e.g. 12"
                      value={form.people}
                      onChange={(e) => update("people", e.target.value)}
                    />
                  </div>
                </div>
                <div className="mt-5">
                  <label htmlFor="message" className={label}>
                    Message
                  </label>
                  <textarea
                    id="message"
                    rows={4}
                    className={input}
                    placeholder="Tell us about your trip — dates, hotel preferences, etc."
                    value={form.message}
                    onChange={(e) => update("message", e.target.value)}
                  />
                </div>
                <button
                  type="submit"
                  className="mt-7 flex w-full items-center justify-center gap-2 rounded-full bg-pine-900 px-6 py-4 font-semibold text-white transition hover:bg-pine-800"
                >
                  <WhatsAppIcon className="h-5 w-5 text-green-400" />
                  Send Enquiry via WhatsApp
                </button>
                <p className="mt-3 text-center text-sm text-pine-900/50">
                  You will be redirected to WhatsApp with your enquiry ready to send.
                </p>
              </form>
            </Reveal>

            {/* Contact cards */}
            <div className="space-y-5 lg:col-span-2">
              {contacts.map((c, i) => (
                <Reveal key={c.city} delay={i * 100}>
                  <div className="relative overflow-hidden rounded-3xl border-l-4 border-gold bg-pine-950 p-7 text-white shadow-lg">
                    <div className="pattern-star-light pointer-events-none absolute inset-0" />
                    <div className="relative">
                      <p className="text-xs font-semibold uppercase tracking-[0.25em] text-gold">{c.city} Contact</p>
                      <p className="mt-2 font-display text-2xl font-bold">{c.name}</p>
                      <a
                        href={`https://wa.me/${c.wa}`}
                        target="_blank"
                        rel="noreferrer"
                        className="mt-3 inline-flex items-center gap-2 text-gold-light transition hover:text-gold"
                      >
                        <WhatsAppIcon className="h-5 w-5 text-green-400" />
                        {c.phone}
                      </a>
                      <a
                        href={`https://wa.me/${c.wa}?text=${encodeURIComponent("Assalamu Alaikum — Sabr & Safar enquiry")}`}
                        target="_blank"
                        rel="noreferrer"
                        className="mt-4 inline-flex items-center gap-2 text-sm font-semibold text-gold transition hover:gap-3"
                      >
                        Chat on WhatsApp <IconArrow className="h-4 w-4" />
                      </a>
                    </div>
                  </div>
                </Reveal>
              ))}

              <Reveal delay={200}>
                <div className="rounded-3xl border border-sand bg-white p-7">
                  <ul className="space-y-4 text-pine-900/80">
                    <li className="flex items-center gap-3">
                      <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-cream text-gold-deep">
                        <IconClock className="h-5 w-5" />
                      </span>
                      Available 24/7 — Makkah &amp; Madina teams
                    </li>
                    <li className="flex items-center gap-3">
                      <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-cream text-gold-deep">
                        <IconPin className="h-5 w-5" />
                      </span>
                      Serving pilgrims from around the world
                    </li>
                    <li className="flex items-center gap-3">
                      <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-cream text-gold-deep">
                        <IconUsers className="h-5 w-5" />
                      </span>
                      Groups of 10+ welcome — special rates
                    </li>
                  </ul>
                </div>
              </Reveal>
            </div>
          </div>
        </div>
      </section>

      {/* Footer */}
      <footer className="pattern-star-light bg-pine-950 pb-8 pt-16 text-gold-light/70">
        <div className="mx-auto grid max-w-6xl gap-10 px-5 md:grid-cols-3">
          <div>
            <div className="flex items-center gap-3">
              <LogoMark className="h-16 w-auto" />
              <span className="leading-none">
                <span className="block font-display text-xl font-bold tracking-wide text-white">SABR &amp; SAFAR</span>
                <span className="mt-1 block font-arabic text-lg leading-tight text-gold" dir="rtl">
                  صبر وسفر
                </span>
              </span>
            </div>
            <p className="mt-4 font-display text-lg italic text-gold-light">
              Your Sacred Journey, Our Responsibility.
            </p>
          </div>

          <div>
            <h4 className="font-display text-lg font-semibold text-white">Quick Links</h4>
            <ul className="mt-4 space-y-2.5">
              {navLinks.map((l) => (
                <li key={l.href}>
                  <a href={l.href} className="transition hover:text-gold">
                    {l.label}
                  </a>
                </li>
              ))}
            </ul>
          </div>

          <div>
            <h4 className="font-display text-lg font-semibold text-white">Our Contacts</h4>
            <ul className="mt-4 space-y-3">
              {contacts.map((c) => (
                <li key={c.city}>
                  <span className="block text-xs uppercase tracking-[0.2em] text-gold">{c.city}</span>
                  <a
                    href={`https://wa.me/${c.wa}`}
                    target="_blank"
                    rel="noreferrer"
                    className="transition hover:text-gold"
                  >
                    {c.name} — {c.phone}
                  </a>
                </li>
              ))}
            </ul>
          </div>
        </div>

        <div className="mx-auto mt-12 flex max-w-6xl flex-col items-center justify-between gap-3 border-t border-white/10 px-5 pt-6 text-sm sm:flex-row">
          <p>
            © {new Date().getFullYear()} Sabr &amp; Safar <span dir="rtl">صبر وسفر</span> — All rights reserved.
          </p>
          <p className="font-display italic text-gold-light/80">Be Patient… Peace will come from Allah in time!</p>
        </div>
      </footer>

      {/* Floating WhatsApp button */}
      <a
        href={waLink("Assalamu Alaikum — Sabr & Safar")}
        target="_blank"
        rel="noreferrer"
        aria-label="Chat on WhatsApp"
        className="group fixed bottom-6 right-6 z-50"
      >
        <span className="absolute inset-0 animate-ping rounded-full bg-[#25D366] opacity-30" />
        <span className="relative flex h-14 w-14 items-center justify-center rounded-full bg-[#25D366] text-white shadow-xl transition group-hover:scale-110">
          <WhatsAppIcon className="h-7 w-7" />
        </span>
        <span className="pointer-events-none absolute right-full top-1/2 mr-3 -translate-y-1/2 whitespace-nowrap rounded-full bg-pine-950 px-4 py-2 text-sm text-white opacity-0 transition group-hover:opacity-100">
          Chat with us
        </span>
      </a>
    </div>
  );
}
