"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

const NAV_ITEMS = [
  { href: "/", label: "Overview" },
  { href: "/events", label: "Events" },
  { href: "/simulator", label: "Simulator" },
];

export function AppHeader() {
  const pathname = usePathname();

  return (
    <header className="shell-header">
      <div className="shell-header-inner">
        <div className="brand-group">
          <Link href="/" className="brand">
            OUTBOX
          </Link>
          <nav className="nav-links" aria-label="Main navigation">
            {NAV_ITEMS.map((item) => {
              const active =
                item.href === "/"
                  ? pathname === "/"
                  : pathname.startsWith(item.href);
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  className={`nav-link${active ? " nav-link-active" : ""}`}
                >
                  {item.label}
                </Link>
              );
            })}
          </nav>
        </div>
      </div>
    </header>
  );
}
