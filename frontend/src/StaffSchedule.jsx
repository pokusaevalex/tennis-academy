import { useEffect, useEffectEvent, useState } from 'react'

const dateLabel = new Intl.DateTimeFormat('en-US', {
  weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC',
})

function ScheduleGroups({ data, moveDate }) {
  const weekly = data.role === 'coach'
  const groups = weekly ? Array.from({ length: 7 }, (_, offset) => {
    const date = moveDate(data.start, offset)
    return {
      id: date, title: dateLabel.format(new Date(date)),
      events: data.events.filter(event =>
        event.starts_at < moveDate(date, 1) && event.ends_at > date + 'T00:00:00'),
    }
  }) : data.coaches.map(coach => ({
    id: coach.coach_id, title: coach.name,
    events: data.events.filter(event => event.coach_id === coach.coach_id),
  }))

  return (
    <div className="staff-groups">
      {groups.length === 0 && <p>No coaches assigned.</p>}
      {groups.map(group => (
        <section key={group.id} className="family-card">
          <h2>{group.title}</h2>
          {!group.events.length && <p>No scheduled sessions</p>}
          {group.events.map(event => (
            <article key={event.starts_at}>
              <strong>{event.starts_at.slice(11, 16)} &ndash; {event.ends_at.slice(11, 16)}</strong>
              <div>{event.title || 'Private lesson'}</div>
              {event.player_name && <div>{event.player_name}</div>}
              <small>Court {event.court_id}</small>
            </article>
          ))}
        </section>
      ))}
    </div>
  )
}

export default function StaffSchedule({ player, signOut, busy, message, today, moveDate, onExpired }) {
  const [day, setDay] = useState(today)
  const [result, setResult] = useState(null)
  const expired = useEffectEvent(onExpired)

  useEffect(() => {
    const controller = new AbortController()
    async function load() {
      try {
        const response = await fetch('/staff/schedule?day=' + day, {
          cache: 'no-store', signal: controller.signal,
        })
        if (controller.signal.aborted) return
        if (response.status === 401) return expired()
        if (response.status === 403) {
          setResult({ day, error: 'This account has no staff scheduling access. Choose For Players or sign out to use a staff account.' })
          return
        }
        if (!response.ok) throw new Error()
        const data = await response.json()
        if (!controller.signal.aborted) setResult({ day, data })
      } catch {
        if (!controller.signal.aborted) setResult({ day, error: 'Unable to load this schedule. Please refresh to try again.' })
      }
    }
    load()
    return () => controller.abort()
  }, [day])

  const current = result?.day === day ? result : null
  const data = current?.data
  const weekly = data?.role === 'coach'
  const step = weekly ? 7 : 1

  return (
    <main className="auth-card staff-page">
      <header>
        <strong>Kim Grant Tennis</strong>
        <span>{player.name}</span>
        <button type="button" disabled={busy} onClick={signOut}>Sign out</button>
      </header>
      {message && <p role="alert">{message}</p>}
      {!current && <p role="status">Checking staff access...</p>}
      {current?.error && <p role="alert">{current.error}</p>}
      {data && (
        <>
          <h1>{weekly ? 'My weekly dashboard' : 'Daily scheduler'}</h1>
          <p>{weekly ? data.coaches[0].name : 'All coaches'} &middot; Pacific time</p>
          <div className="staff-dates">
            <button type="button" onClick={() => setDay(moveDate(day, -step))}>Previous</button>
            <input type="date" aria-label="Schedule date" min="1900-01-01" max="9998-12-31"
              value={day} onChange={event => {
                if (event.target.value && event.target.validity.valid) setDay(event.target.value)
              }} />
            <button type="button" onClick={() => setDay(moveDate(day, step))}>Next</button>
            <button type="button" onClick={() => setDay(today)}>Today</button>
          </div>
          <ScheduleGroups data={data} moveDate={moveDate} />
        </>
      )}
    </main>
  )
}
