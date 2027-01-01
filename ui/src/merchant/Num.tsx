import type { ReactNode } from 'react';

/** A number, price, phone or time that must read left to right with tabular digits. */
export function Num({ children }: { children: ReactNode }) {
  return <span dir="ltr" className="merchant-num tabular-nums">{children}</span>;
}
