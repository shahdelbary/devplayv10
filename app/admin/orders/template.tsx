import type { ReactNode } from "react";

/**
 * The Item4Gamer dispatch controls used to sit here. They called a supplier
 * that no longer exists, so pressing them could only fail; they are gone
 * rather than left on the page looking usable.
 */
export default function AdminOrdersTemplate({ children }: { children: ReactNode }) {
  return <>{children}</>;
}
