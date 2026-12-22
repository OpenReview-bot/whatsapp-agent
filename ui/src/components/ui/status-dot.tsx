/**
 * #263: an 8px status dot for sidebar rows, drawn from the dashboard tokens. It carries its own
 * screen-reader text, so the state is announced even when the row text does not say it.
 * Pulsing stops for readers who ask for reduced motion.
 */
export type StatusDotVariant = 'success' | 'neutral';

export function StatusDot({ variant, label, isPulsing = false }: { variant: StatusDotVariant; label: string; isPulsing?: boolean }) {
  return <span className={`wa-status-dot is-${variant}${isPulsing ? ' is-pulsing' : ''}`}><span className="sr-only">{label}</span></span>;
}
