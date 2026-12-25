export function BrandMark() {
  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 20 20"
      fill="none"
      aria-hidden="true"
      className="brand-mark"
    >
      <rect
        x="1.5"
        y="1.5"
        width="17"
        height="17"
        rx="2.5"
        stroke="currentColor"
        strokeWidth="1.5"
      />
      <path
        d="M5 10.5H7.6L9.1 7.2L11.2 12.8L12.6 10.5H15"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

interface IconProps {
  size?: number;
  className?: string;
}

function Svg({
  size = 14,
  className,
  children,
}: IconProps & { children: React.ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.45"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
      style={{ flexShrink: 0 }}
    >
      {children}
    </svg>
  );
}

export function IconOverview(p: IconProps) {
  return (
    <Svg {...p}>
      <rect x="2" y="2" width="5" height="5" rx="0.8" />
      <rect x="9" y="2" width="5" height="5" rx="0.8" />
      <rect x="2" y="9" width="5" height="5" rx="0.8" />
      <rect x="9" y="9" width="5" height="5" rx="0.8" />
    </Svg>
  );
}

export function IconEvents(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M2.5 4h11" />
      <path d="M2.5 8h11" />
      <path d="M2.5 12h7" />
    </Svg>
  );
}

export function IconSimulator(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M1.8 8.5h2.7l1.8-4.5 2.4 8 1.9-5 1.1 1.5h2.5" />
    </Svg>
  );
}

export function IconRefresh(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M13 8a5 5 0 1 1-1.35-3.42" />
      <path d="M13 2.5v2.7h-2.7" />
    </Svg>
  );
}

export function IconSearch(p: IconProps) {
  return (
    <Svg {...p}>
      <circle cx="7" cy="7" r="4.3" />
      <path d="M10.2 10.2 13.5 13.5" />
    </Svg>
  );
}

export function IconReplay(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M3 8a5 5 0 1 0 1.4-3.45" />
      <path d="M3 2.7v2.6h2.6" />
    </Svg>
  );
}

export function IconCopy(p: IconProps) {
  return (
    <Svg {...p}>
      <rect x="5.5" y="5.5" width="8" height="8" rx="1" />
      <path d="M3.5 10.5H3a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v.5" />
    </Svg>
  );
}

export function IconCheck(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M3 8.4 6.2 11.6 13 4.4" />
    </Svg>
  );
}

export function IconAlert(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M8 2.2 14 13H2L8 2.2Z" />
      <path d="M8 6.3v3.1" />
      <circle cx="8" cy="11.2" r="0.4" fill="currentColor" stroke="none" />
    </Svg>
  );
}

export function IconCheckCircle(p: IconProps) {
  return (
    <Svg {...p}>
      <circle cx="8" cy="8" r="5.6" />
      <path d="M5.4 8.2 7.2 10l3.5-3.8" />
    </Svg>
  );
}

export function IconPlay(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M4.2 3.1 12.6 8l-8.4 4.9V3.1Z" fill="currentColor" stroke="none" />
    </Svg>
  );
}

export function IconArrowLeft(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M12.5 8H3.5" />
      <path d="M7.2 4.3 3.5 8l3.7 3.7" />
    </Svg>
  );
}

export function IconArrowRight(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M3.5 8h9" />
      <path d="M8.8 4.3 12.5 8l-3.7 3.7" />
    </Svg>
  );
}

export function IconPlus(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M8 3.2v9.6" />
      <path d="M3.2 8h9.6" />
    </Svg>
  );
}

export function IconShield(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M8 1.9 13 3.8v3.9c0 3.2-2.1 5.4-5 6.4-2.9-1-5-3.2-5-6.4V3.8L8 1.9Z" />
      <path d="M5.8 8.1 7.3 9.6l3-3.2" />
    </Svg>
  );
}

export function ProviderMonogram({
  provider,
  slug,
}: {
  provider: string;
  slug?: string;
}) {
  const key = (provider || slug || "generic").toLowerCase();
  const code =
    key === "stripe"
      ? "ST"
      : key === "shopify"
        ? "SH"
        : key === "github"
          ? "GH"
          : (slug ?? key).slice(0, 2).toUpperCase();

  const cls =
    key === "stripe"
      ? "monogram monogram-st"
      : key === "shopify"
        ? "monogram monogram-sh"
        : key === "github"
          ? "monogram monogram-gh"
          : "monogram";

  return (
    <span className={cls} title={provider}>
      {code}
    </span>
  );
}
