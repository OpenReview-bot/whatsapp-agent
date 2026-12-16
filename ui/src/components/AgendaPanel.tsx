import { useMemo, useState } from 'react';

/**
 * Agenda week grid: appointments rendered in the business timezone from
 * instants, with a per-provider filter and a waitlist queue. Rescheduling is
 * drag-and-drop between day columns with a click-to-move equivalent for
 * keyboard users; both call back into the owner API. This component stays a
 * pure view over props so SSR tests can pin the grid contract.
 */

export interface AgendaAppointmentView {
  id: string;
  serviceId: string;
  providerId: string;
  contactId: string;
  startMs: number;
  endMs: number;
  status: 'held' | 'confirmed' | 'cancelled' | 'attended' | 'no_show';
}

export interface AgendaWaitlistView {
  id: string;
  serviceId: string;
  contactId: string;
  urgency: number;
  status: 'waiting' | 'offered' | 'fulfilled' | 'expired';
}

export interface AgendaPanelProps {
  appointments: AgendaAppointmentView[];
  waitlist: AgendaWaitlistView[];
  timeZone: string;
  weekStartMs: number;
  serviceNames?: Record<string, string>;
  onReschedule?: (appointmentId: string, newStartMs: number) => void;
  onCancel?: (appointmentId: string) => void;
  onAttendance?: (appointmentId: string, outcome: 'attended' | 'no_show') => void;
}

const DAY_MS = 86_400_000;

function dayKey(ms: number, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
}

function timeLabel(ms: number, timeZone: string): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(ms));
}

function dayLabel(ms: number, timeZone: string): string {
  return new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short', day: 'numeric', month: 'short' }).format(new Date(ms));
}

const STATUS_LABEL: Record<AgendaAppointmentView['status'], string> = {
  held: 'Held', confirmed: 'Confirmed', cancelled: 'Cancelled', attended: 'Attended', no_show: 'No-show',
};

export function AgendaPanel(props: AgendaPanelProps) {
  const providers = useMemo(
    () => [...new Set(props.appointments.map((a) => a.providerId))].toSorted(),
    [props.appointments],
  );
  const [providerFilter, setProviderFilter] = useState<string>('all');
  const [movingId, setMovingId] = useState<string | null>(null);
  const visible = props.appointments.filter(
    (a) => a.status !== 'cancelled' && (providerFilter === 'all' || a.providerId === providerFilter),
  );
  const days = Array.from({ length: 7 }, (_, i) => props.weekStartMs + i * DAY_MS);
  const waiting = props.waitlist.filter((w) => w.status === 'waiting' || w.status === 'offered');

  const moveToDay = (appointmentId: string, targetDayMs: number) => {
    const dragged = props.appointments.find((x) => x.id === appointmentId);
    if (!dragged) return;
    const sourceDayMs = days.find((d) => dayKey(d, props.timeZone) === dayKey(dragged.startMs, props.timeZone));
    if (sourceDayMs === undefined) return;
    props.onReschedule?.(dragged.id, dragged.startMs + (targetDayMs - sourceDayMs));
    setMovingId(null);
  };

  return (
    <section className="agenda-panel" aria-label="Agenda">
      <header>
        <h2>Agenda</h2>
        <label>
          Provider
          <select value={providerFilter} onChange={(e) => setProviderFilter(e.target.value)} aria-label="Filter by provider">
            <option value="all">All providers</option>
            {providers.map((p) => (
              <option key={p} value={p}>{p}</option>
            ))}
          </select>
        </label>
        <span>{props.timeZone}</span>
      </header>
      <div className="agenda-week" role="grid" aria-label="Week appointments">
        {days.map((dayMs) => {
          const key = dayKey(dayMs, props.timeZone);
          const dayAppointments = visible
            .filter((a) => dayKey(a.startMs, props.timeZone) === key)
            .toSorted((a, b) => a.startMs - b.startMs);
          return (
            <div key={key} className="agenda-day" aria-label={dayLabel(dayMs, props.timeZone)}>
              <h3>{dayLabel(dayMs, props.timeZone)}</h3>
              {props.onReschedule && movingId ? (
                <button
                  type="button"
                  onClick={() => moveToDay(movingId, dayMs)}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={(e) => {
                    e.preventDefault();
                    moveToDay(e.dataTransfer.getData('text/agenda-appointment') || movingId, dayMs);
                  }}
                >
                  Move here
                </button>
              ) : null}
              {dayAppointments.length === 0 ? (
                <p>No appointments</p>
              ) : (
                <ul>
                  {dayAppointments.map((a) => (
                    <li key={a.id}>
                      <span>{timeLabel(a.startMs, props.timeZone)}–{timeLabel(a.endMs, props.timeZone)}</span>
                      <span>{props.serviceNames?.[a.serviceId] ?? a.serviceId}</span>
                      <span>{a.providerId}</span>
                      <span data-status={a.status}>{STATUS_LABEL[a.status]}</span>
                      {props.onReschedule ? (
                        <button
                          type="button"
                          draggable
                          aria-pressed={movingId === a.id}
                          onClick={() => setMovingId(movingId === a.id ? null : a.id)}
                          onDragStart={(e) => {
                            e.dataTransfer.setData('text/agenda-appointment', a.id);
                            setMovingId(a.id);
                          }}
                        >
                          Move
                        </button>
                      ) : null}
                      {props.onCancel && a.status !== 'attended' && a.status !== 'no_show' ? (
                        <button type="button" onClick={() => props.onCancel?.(a.id)}>Cancel</button>
                      ) : null}
                      {props.onAttendance && a.status === 'confirmed' ? (
                        <>
                          <button type="button" onClick={() => props.onAttendance?.(a.id, 'attended')}>Attended</button>
                          <button type="button" onClick={() => props.onAttendance?.(a.id, 'no_show')}>No-show</button>
                        </>
                      ) : null}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          );
        })}
      </div>
      <aside aria-label="Waitlist">
        <h3>Waitlist</h3>
        {waiting.length === 0 ? (
          <p>Waitlist is empty</p>
        ) : (
          <ol>
            {waiting.map((w) => (
              <li key={w.id}>
                <span>{w.contactId}</span>
                <span>{props.serviceNames?.[w.serviceId] ?? w.serviceId}</span>
                <span>urgency {w.urgency}</span>
                <span>{w.status}</span>
              </li>
            ))}
          </ol>
        )}
      </aside>
    </section>
  );
}
