"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { BrandMark, IconEvents, IconOverview, IconSimulator } from "./Icons";

const NAV_ITEMS = [
  { href: "/", label: "Overview", Icon: IconOverview },
  { href: "/events", label: "Events", Icon: IconEvents },
  { href: "/simulator", label: "Simulator", Icon: IconSimulator },
];

export function AppHeader() {
  const pathname = usePathname();

  return (
    <header className="shell-header">
      <div className="shell-header-inner">
        <div className="brand-group">
          <Link href="/" className="brand">
            <BrandMark />
            <span>OUTBOX</span>
          </Link>
          <span className="brand-divider" aria-hidden="true" />
          <nav className="nav-links" aria-label="Main navigation">
            {NAV_ITEMS.map(({ href, label, Icon }) => {
              const active =
                href === "/" ? pathname === "/" : pathname.startsWith(href);
              return (
                <Link
                  key={href}
                  href={href}
                  className={`nav-link${active ? " nav-link-active" : ""}`}
                >
                  <Icon size={13} />
                  <span>{label}</span>
                </Link>
              );
            })}
          </nav>
        </div>
        <div className="header-meta">
          <span className="header-chip">POSTGRES QUEUE</span>
        </div>
      </div>
    </header>
  );
}
