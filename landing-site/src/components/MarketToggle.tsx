import { Globe } from "lucide-react";
import { MARKETS, type Locale, type MarketId } from "../data/pricing";

interface MarketToggleProps {
  marketId: MarketId;
  onMarketChange: (market: MarketId) => void;
  locale: Locale;
  showAedNote?: boolean;
  compact?: boolean;
}

export function MarketToggle({
  marketId,
  onMarketChange,
  locale,
  showAedNote = false,
  compact = false,
}: MarketToggleProps) {
  const activeMarket = MARKETS[marketId];

  return (
    <div className="inline-flex flex-col items-start gap-1.5">
      <div
        role="group"
        aria-label={locale === "ar" ? "اختر السوق والعملة" : "Select regional market and currency"}
        className={`inline-flex items-center rounded-xl border border-[#E4E4DF] bg-white p-1 ${
          compact ? "text-xs" : "text-sm"
        }`}
      >
        <span
          className="inline-flex items-center px-2 text-[#52525B]"
          aria-hidden="true"
        >
          <Globe className={compact ? "h-3.5 w-3.5" : "h-4 w-4"} />
        </span>
        {(["EG", "GCC"] as const).map((id) => {
          const item = MARKETS[id];
          const isActive = marketId === id;
          return (
            <button
              key={id}
              type="button"
              aria-pressed={isActive}
              onClick={() => onMarketChange(id)}
              className={`cursor-pointer rounded-lg font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#047857] ${
                compact ? "px-2.5 py-1.5" : "px-3.5 py-2"
              } ${
                isActive
                  ? "bg-[#0B3B2E] text-white"
                  : "text-[#52525B] hover:bg-[#F3F3EE] hover:text-[#18181B]"
              }`}
            >
              {compact ? item.shortLabel[locale] : item.label[locale]}
            </button>
          );
        })}
      </div>

      {showAedNote && activeMarket.aedParityNote ? (
        <p className="text-xs font-medium text-[#52525B] ps-1">
          {activeMarket.aedParityNote[locale]}
        </p>
      ) : null}
    </div>
  );
}
