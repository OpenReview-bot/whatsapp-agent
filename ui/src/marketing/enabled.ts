/**
 * #265 (option A): the seller's marketing pages (/start funnel, /lp/*
 * landing pages) ship only in builds that opt in with VITE_MARKETING_PAGES=1.
 * A buyer's install serves the dashboard on those paths, and the default
 * bundle carries no marketing chunks because this constant is replaced at
 * build time and the lazy imports behind it are dropped.
 */
export const MARKETING_PAGES_ENABLED: boolean = import.meta.env.VITE_MARKETING_PAGES === '1';
