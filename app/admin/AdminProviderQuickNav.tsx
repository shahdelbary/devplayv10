"use client";

import { Boxes, Link2, PackagePlus, Settings2 } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";

import styles from "./admin-provider-quick-nav.module.css";

// Item4Gamer shut down, so its pages are not linked from anywhere any more
// and /admin/item4gamer redirects away. These are the provider-agnostic
// tools that work with FoxReload.
const links = [
  { href: "/admin/products", label: "منتجات المتجر", icon: Boxes },
  { href: "/admin/product-mapping", label: "ربط الباقات", icon: Link2 },
  { href: "/admin/pricing", label: "الأسعار والأرباح", icon: PackagePlus },
  { href: "/admin/providers", label: "إعدادات المورد", icon: Settings2 },
];

export function AdminProviderQuickNav() {
  const pathname = usePathname();
  return <nav className={styles.nav} aria-label="إدارة المورد"><span className={styles.brand}><b>FoxReload</b><small>المورد الحالي</small></span><div>{links.map((item) => { const Icon = item.icon; const active = pathname === item.href || pathname.startsWith(item.href + "/"); return <Link key={item.href} href={item.href} data-active={active}><Icon size={14}/>{item.label}</Link>; })}</div></nav>;
}
