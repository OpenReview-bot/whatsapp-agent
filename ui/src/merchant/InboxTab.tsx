import type { DraftDetail, Inbox, InboxFilter } from './api';
import { money, shortDate } from './format';
import { Num } from './Num';
import type { MerchantLocale, MerchantStrings } from './strings';

export interface InboxTabProps {
  t: MerchantStrings;
  locale: MerchantLocale;
  inbox: Inbox | null;
  detail: DraftDetail | null;
  onFilter: (filter: InboxFilter) => void;
  onSelectDraft: (id: string) => void;
}

export function InboxTab({ t, locale, inbox, detail, onFilter, onSelectDraft }: InboxTabProps) {
  const filters: Array<[InboxFilter, string]> = [['drafts', t.filterDrafts], ['human', t.filterHuman], ['all', t.filterAll]];
  const empty = inbox !== null && inbox.drafts.length === 0 && inbox.chats.length === 0;
  return (
    <section className="space-y-4">
      <div role="tablist" className="flex flex-wrap gap-2">
        {filters.map(([filter, label]) => (
          <button key={filter} type="button" role="tab" aria-selected={inbox?.filter === filter}
            className={`rounded-full border px-3 py-1 text-sm ${inbox?.filter === filter ? 'border-emerald-600 bg-emerald-50' : ''}`}
            onClick={() => onFilter(filter)}>{label}</button>
        ))}
      </div>
      <div className="grid gap-4 lg:grid-cols-2">
        <ul className="space-y-2">
          {empty ? <li className="text-slate-500">{t.noItems}</li> : null}
          {inbox?.drafts.map((draft) => (
            <li key={draft.id}>
              <button type="button" className="w-full rounded-xl border bg-white p-3 text-start" onClick={() => onSelectDraft(draft.id)}>
                <Num>{draft.customerPhone ?? ''}</Num>
                <p className="mt-1 line-clamp-2 text-sm text-slate-600">{draft.customerMessage}</p>
                <p className="text-xs text-slate-400"><Num>{shortDate(draft.createdAtMs, locale)}</Num></p>
              </button>
            </li>
          ))}
          {inbox?.chats.map((chat) => (
            <li key={chat.chatId} className="rounded-xl border bg-white p-3">
              <p className="font-semibold">{chat.name}</p>
              <Num>{chat.customerPhone ?? ''}</Num>
              {chat.lastMessage ? <p className="mt-1 line-clamp-2 text-sm text-slate-600">{chat.lastMessage}</p> : null}
            </li>
          ))}
        </ul>
        {detail ? (
          <article className="space-y-3 rounded-xl border bg-white p-4">
            <div><p className="text-xs text-slate-500">{t.customerSaid}</p><p>{detail.draft.customerMessage}</p></div>
            <div><p className="text-xs text-slate-500">{t.suggestedReply}</p><p className="rounded-lg bg-emerald-50 p-2">{detail.draft.proposedReply}</p></div>
            <p className="text-xs text-slate-500">{t.approveSoon}</p>
            {detail.orders.length > 0 ? (
              <div>
                <p className="text-xs text-slate-500">{t.customerOrders}</p>
                <ul>
                  {detail.orders.map((order) => (
                    <li key={order.referenceId} className="text-sm">
                      <Num>{`#${order.referenceId}`}</Num> · <Num>{money(order.totalCents, order.currency)}</Num>
                      {order.cod ? <span className="ms-2 rounded bg-amber-100 px-1 text-xs">{t.codBadge}</span> : null}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            {detail.cart ? (
              <p className="text-sm"><span className="text-slate-500">{t.activeCart}: </span>{detail.cart.itemsSummary} · <Num>{money(detail.cart.totalCents, detail.cart.currency)}</Num></p>
            ) : null}
          </article>
        ) : null}
      </div>
    </section>
  );
}
