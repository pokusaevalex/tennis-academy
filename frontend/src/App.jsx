import { useEffect, useRef, useState } from 'react'
import StaffSchedule from './StaffSchedule.jsx'
import ClinicsPage from './ClinicsPage.jsx'
import { ClinicRegistration, MyClinics } from './ClinicEnrollment.jsx'
import ProfilePage from './ProfilePage.jsx'
import FamilyPage from './FamilyPage.jsx'

const courtClock = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'America/Los_Angeles',
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
})

function courtNow() {
  return courtClock.format(new Date()).replace(' ', 'T')
}

const slotLabels = {
  available: 'Available', booked: 'Booked', yours: 'Your reservation', unavailable: 'Unavailable',
}

function lessonEnd(start, duration) {
  const [hour, minute] = start.split(':').map(Number)
  const end = hour * 60 + minute + duration
  return [Math.floor(end / 60) % 24, end % 60].map(value => String(value).padStart(2, '0')).join(':')
}
const bookingLocations = ['Winter Lodge', 'Woodside High', 'Willow Oak Park']
const bookingSections = {
  calendar: 'Book a Lesson',
  'clinics-camps': 'Clinics & Camps',
  'winter-clinics': 'Winter Clinics',
  'fall-clinics': 'Fall Clinics',
  more: 'More',
}

function moveCalendarDate(date, days) {
  const day = new Date(`${date || courtNow().slice(0, 10)}T00:00:00Z`)
  day.setUTCDate(day.getUTCDate() + days)
  return day.toISOString().slice(0, 10)
}

function DailyCalendar({ date, setDate, revision, busy, onBook, onCancel, feedback }) {
  const [result, setResult] = useState(null)
  const current = result?.date === date && result.revision === revision ? result : null
  const now = courtNow()

  useEffect(() => {
    if (!date) return
    const controller = new AbortController()

    async function loadDay() {
      try {
        const query = new URLSearchParams({ booking_date: date, duration_minutes: '30' })
        const response = await fetch(`/availability?${query}`, {
          cache: 'no-store', signal: controller.signal,
        })
        if (!response.ok) throw new Error()
        const day = await response.json()
        if (!controller.signal.aborted) setResult({ date, revision, day })
      } catch {
        if (!controller.signal.aborted) setResult({ date, revision })
      }
    }

    loadDay()
    return () => controller.abort()
  }, [date, revision])

  return (
    <section className="daily-calendar" aria-label="Winter Lodge booking calendar">
      <div className="calendar-controls">
        <div className="calendar-day-buttons">
          <button type="button" onClick={() => setDate(courtNow().slice(0, 10))}>Today</button>
          <button type="button" aria-label="Previous day" onClick={() => setDate(moveCalendarDate(date, -1))}>‹</button>
          <button type="button" aria-label="Next day" onClick={() => setDate(moveCalendarDate(date, 1))}>›</button>
        </div>
        <label className="calendar-date">
          Calendar date
          <input type="date" value={date} onChange={event => setDate(event.target.value)} />
        </label>
      </div>
      {feedback}
      {date && !current && <p role="status">Loading calendar…</p>}
      {current && !current.day && <p role="alert">Could not load the court calendar.</p>}
      {current?.day?.coaches.length === 0 && <p role="status">No coaches are listed yet.</p>}
      {current?.day?.coaches.length > 0 && (
        <div className="calendar-scroll" tabIndex={0} role="region" aria-label="Daily coach slots">
          <table className="calendar-grid" style={{ '--coach-count': current.day.coaches.length }}>
            <thead>
              <tr>
                <th scope="col">Time (PT)</th>
                {current.day.coaches.map(coach => (
                  <th scope="col" key={coach.coach_id}>{coach.name}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {current.day.slots.map(({ time, coaches }) => (
                <tr key={time}>
                  <th scope="row">{time.slice(0, 5)}</th>
                  {coaches.map((cell, index) => {
                    const coachName = current.day.coaches[index].name
                    const slot = { ...cell, date, time, coach_name: coachName }
                    const reservation = cell.status === 'yours'
                      ? { ...slot, date: cell.reservation_date, time: cell.reservation_time }
                      : null
                    const label = cell.status === 'yours' ? `Your reservation · Court ${cell.court_id}` : slotLabels[cell.status]
                    const action = cell.status === 'yours' ? onCancel : onBook
                    const actionable = cell.status === 'yours' || cell.status === 'available'
                    return (
                      <td key={cell.coach_id} className={`calendar-cell calendar-${cell.status}`}>
                        {actionable && `${date}T${time}` > now ? (
                          <button type="button" disabled={busy} onClick={() => action(reservation ?? slot)}
                            aria-label={`${label}, ${coachName}, ${time.slice(0, 5)}`}>
                            {label}
                          </button>
                        ) : <span>{label}</span>}
                      </td>
                    )
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  )
}

function currentView() {
  const hash = window.location.hash
  if (hash === '#reservations/upcoming') return 'upcoming'
  if (hash === '#reservations/history') return 'history'
  if (hash === '#profile') return 'profile'
  if (hash === '#family') return 'family'
  if (hash === '#my-clinics') return 'my-clinics'
  if (/^#clinic-register\/[1-9]\d*$/.test(hash)) return hash.slice(1)
  const section = hash.slice(1)
  return Object.hasOwn(bookingSections, section) ? section : 'calendar'
}

function PlayerMenu({ player, signOut, busy }) {
  const [hovered, setHovered] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const menu = useRef(null)
  const trigger = useRef(null)
  const open = hovered || expanded

  function closeMenu() {
    setHovered(false)
    setExpanded(false)
  }

  useEffect(() => {
    function dismiss(event) {
      if (!menu.current.contains(event.target)) closeMenu()
    }

    document.addEventListener('pointerdown', dismiss)
    window.addEventListener('hashchange', closeMenu)
    return () => {
      document.removeEventListener('pointerdown', dismiss)
      window.removeEventListener('hashchange', closeMenu)
    }
  }, [])

  return (
    <div className="player-menu" ref={menu}
      onPointerEnter={event => {
        if (event.pointerType === 'mouse') setHovered(true)
      }}
      onPointerLeave={() => {
        if (!menu.current.querySelector('.player-menu-links').contains(document.activeElement)) {
          setHovered(false)
        }
      }}
      onBlur={event => {
        if (!event.currentTarget.contains(event.relatedTarget)) closeMenu()
      }}
      onKeyDown={event => {
        if (open && event.key === 'Escape') {
          closeMenu()
          trigger.current.focus()
        }
      }}
    >
      <button type="button" ref={trigger} aria-expanded={open} aria-controls="player-menu-links"
        onClick={() => {
          if (expanded) closeMenu()
          else setExpanded(true)
        }}
      >
        {player.name} <span aria-hidden="true">▾</span>
      </button>
      <nav className="player-menu-links" id="player-menu-links" aria-label="Player account" hidden={!open}>
        <a href="#reservations/upcoming" onClick={closeMenu}>Upcoming reservations</a>
        <a href="#reservations/history" onClick={closeMenu}>Reservation history</a>
        <a href="#profile" onClick={closeMenu}>Personal Information</a>
        <a href="#family" onClick={closeMenu}>My Family</a>
        <a href="#my-clinics" onClick={closeMenu}>My Clinics</a>
        <button type="button" onClick={signOut} disabled={busy}>
          {busy ? 'Signing out…' : 'Sign out'}
        </button>
      </nav>
    </div>
  )
}

function CourtAvailability({ player, setPlayer, signOut, busy, message }) {
  const [view, setView] = useState(currentView)
  const [locationIndex, setLocationIndex] = useState(0)
  const page = useRef(null)
  const [calendarDate, setCalendarDate] = useState(() => courtNow().slice(0, 10))
  const [error, setError] = useState('')
  const [booking, setBooking] = useState(false)
  const [bookingMessage, setBookingMessage] = useState('')
  const [reservations, setReservations] = useState(null)
  const [loadingReservations, setLoadingReservations] = useState(false)
  const [reservationLoadError, setReservationLoadError] = useState('')
  const [reservationError, setReservationError] = useState('')
  const [cancellingId, setCancellingId] = useState(null)
  const [calendarRevision, setCalendarRevision] = useState(0)
  const [lessonDraft, setLessonDraft] = useState(null)
  const lessonDialog = useRef(null)
  const [calendarAction, setCalendarAction] = useState(false)
  const cancelling = cancellingId !== null
  const showReservations = view === 'upcoming' || view === 'history'
  const now = courtNow()
  const visibleReservations = (reservations ?? [])
    .filter(reservation => {
      const upcoming = `${reservation.date}T${reservation.time}` > now
      return view === 'upcoming' ? upcoming : !upcoming
    })
    .sort((left, right) => {
      const order = `${left.date}T${left.time}`.localeCompare(`${right.date}T${right.time}`)
      return view === 'upcoming' ? order : -order
    })

  useEffect(() => {
    function updateView() {
      setView(currentView())
    }

    window.addEventListener('hashchange', updateView)
    return () => window.removeEventListener('hashchange', updateView)
  }, [])

  useEffect(() => {
    const heading = page.current.querySelector('h1')
    const selectedTab = page.current.querySelector('[role="tab"][aria-selected="true"]')
    const target = heading ?? selectedTab
    target?.focus({ preventScroll: true })
  }, [view])

  useEffect(() => {
    if (!showReservations) return
    const controller = new AbortController()

    async function loadReservations() {
      setLoadingReservations(true)
      setReservationLoadError('')
      try {
        const response = await fetch('/reservations', { cache: 'no-store', signal: controller.signal })
        if (!response.ok) throw new Error()
        const list = await response.json()
        if (!controller.signal.aborted) setReservations(list)
      } catch {
        if (!controller.signal.aborted) setReservationLoadError('Could not load your reservations. Try again.')
      } finally {
        if (!controller.signal.aborted) setLoadingReservations(false)
      }
    }

    loadReservations()
    return () => controller.abort()
  }, [showReservations, calendarRevision])

  async function cancelLesson(reservation, fromCalendar = false) {
    const { court_id, coach_name, date, time } = reservation
    if (`${date}T${time}` <= courtNow()) return
    const lesson = coach_name ? `lesson with ${coach_name}` : 'lesson'
    if (!window.confirm(`Cancel your ${lesson} on Court ${court_id} on ${date} at ${time.slice(0, 5)} PT?`)) return

    setCalendarAction(fromCalendar)
    setCancellingId(reservation.reservation_id)
    setReservationError('')
    setBookingMessage('')
    setError('')
    try {
      const response = await fetch(`/reservations/${reservation.reservation_id}`, {
        method: 'DELETE',
      })
      if (!response.ok) throw new Error()

      setCalendarRevision(revision => revision + 1)
    } catch {
      setReservationError('Could not cancel the lesson. Try again.')
    } finally {
      setCancellingId(null)
    }
  }

  async function bookLesson(slot) {
    setCalendarAction(true)
    setBooking(true)
    setBookingMessage('')
    setError('')
    setReservationError('')

    try {
      const response = await fetch('/reservations', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          coach_id: slot.coach_id, date: slot.date, time: slot.time, duration_minutes: slot.duration_minutes,
        }),
      })

      if (response.status === 201) {
        const reservation = await response.json()
        setBookingMessage(`${reservation.duration_minutes}-minute lesson booked with ${reservation.coach_name} on Court ${reservation.court_id}.`)
      } else if (response.status === 409) {
        setBookingMessage('This slot was just booked')
      } else if (response.status === 401) {
        setError('Your session expired. Sign in again to book a lesson.')
        return
      } else {
        throw new Error()
      }

      setCalendarRevision(revision => revision + 1)
    } catch {
      setError('Could not book the lesson. Try again.')
    } finally {
      setBooking(false)
      lessonDialog.current?.close()
    }
  }

  function confirmCalendarBooking(slot) {
    if (`${slot.date}T${slot.time}` <= courtNow()) return
    const options = slot.available_durations
    if (!options?.length) return
    setLessonDraft({ ...slot, duration_minutes: options.includes(60) ? 60 : 30 })
    lessonDialog.current.showModal()
  }

  return (
    <main className="auth-card signed-in-card booking-page" ref={page}>
      <header className="booking-header">
        <span className="booking-brand">Kim Grant Tennis</span>
        <nav className="booking-nav" aria-label="Winter Lodge programs">
          {Object.entries(bookingSections).map(([section, label]) => (
            <a key={section} href={`#${section}`} aria-current={view === section ? 'page' : undefined}>
              {label}
            </a>
          ))}
        </nav>
        <PlayerMenu player={player} signOut={signOut} busy={busy} />
      </header>
      {message && <p role="alert">{message}</p>}
      {view === 'calendar' && (
        <>
          <div className="location-tabs" role="tablist" aria-label="Booking location"
            onKeyDown={event => {
              const last = bookingLocations.length - 1
              const next = {
                ArrowLeft: locationIndex === 0 ? last : locationIndex - 1,
                ArrowRight: locationIndex === last ? 0 : locationIndex + 1,
                Home: 0,
                End: last,
              }[event.key]
              if (next === undefined) return
              event.preventDefault()
              setLocationIndex(next)
              event.currentTarget.querySelectorAll('[role="tab"]')[next].focus()
            }}
          >
            {bookingLocations.map((location, index) => (
              <button key={location} id={`location-tab-${index}`} type="button" role="tab"
                aria-selected={index === locationIndex} tabIndex={index === locationIndex ? 0 : -1}
                aria-controls={`location-panel-${index}`} onClick={() => setLocationIndex(index)}>
                {location}
              </button>
            ))}
          </div>
          {bookingLocations.map((location, index) => (
            <div key={location} id={`location-panel-${index}`} role="tabpanel"
              aria-labelledby={`location-tab-${index}`} hidden={index !== locationIndex} tabIndex={0}>
              {index === locationIndex && (index === 0 ? (
                <DailyCalendar
                  date={calendarDate}
                  setDate={setCalendarDate}
                  revision={calendarRevision}
                  busy={booking || cancelling}
                  onBook={confirmCalendarBooking}
                  onCancel={slot => cancelLesson(slot, true)}
                  feedback={calendarAction && (
                    <>
                      {bookingMessage && <p role="status">{bookingMessage}</p>}
                      {(error || reservationError) && <p role="alert">{error || reservationError}</p>}
                    </>
                  )}
                />
              ) : (
                <p className="location-placeholder">Booking at {location} is coming soon</p>
              ))}
            </div>
          ))}
        </>
      )}
      {view === 'profile' && <ProfilePage onSaved={name => setPlayer(current =>
        current && current.player_id === player.player_id ? { ...current, name } : current)} />}
      {view === 'family' && <FamilyPage />}
      {view === 'clinics-camps' && <ClinicsPage />}
      {view.startsWith('clinic-register/') && <ClinicRegistration key={view} sessionId={view.split('/')[1]} />}
      {view === 'my-clinics' && <MyClinics />}
      {view !== 'calendar' && view !== 'clinics-camps' && Object.hasOwn(bookingSections, view) && (
        <section className="program-section" aria-labelledby="program-title">
          <h1 id="program-title" tabIndex={-1}>{bookingSections[view]}</h1>
          <p>Schedule coming soon</p>
        </section>
      )}
      {showReservations && (
        <section className="my-reservations" aria-labelledby="reservations-title">
          <a className="back-to-calendar" href="#calendar">← Back to calendar</a>
          <h1 id="reservations-title" tabIndex={-1}>My reservations</h1>
          <nav className="reservation-tabs" aria-label="Reservation views">
            <a href="#reservations/upcoming" aria-current={view === 'upcoming' ? 'page' : undefined}>
              Upcoming reservations
            </a>
            <a href="#reservations/history" aria-current={view === 'history' ? 'page' : undefined}>
              Reservation history
            </a>
          </nav>
          {loadingReservations && <p role="status">Loading reservations…</p>}
          {reservationLoadError && <p role="alert">{reservationLoadError}</p>}
          {!calendarAction && reservationError && <p role="alert">{reservationError}</p>}
          {reservations && !loadingReservations && !reservationLoadError && visibleReservations.length === 0 && (
            <p role="status">{reservations.length === 0 ? 'You have no reservations' : (
              view === 'upcoming' ? 'You have no upcoming reservations' : 'You have no past reservations'
            )}</p>
          )}
          {visibleReservations.length > 0 && (
            <ul className="court-results-grid" role="list">
              {visibleReservations.map(reservation => (
                <li className="court-result" key={reservation.reservation_id}>
                  <strong>Court {reservation.court_id}</strong>
                  <span>{reservation.coach_name ?? 'No coach assigned'}</span>
                  <time dateTime={`${reservation.date}T${reservation.time}`}>
                    {reservation.date} at {reservation.time.slice(0, 5)}
                  </time>
                  <p>{reservation.duration_minutes} minutes</p>
                  {view === 'upcoming' && (
                    <button
                      type="button"
                      disabled={cancelling || booking || loadingReservations}
                      onClick={() => cancelLesson(reservation)}
                    >
                      {cancellingId === reservation.reservation_id ? 'Cancelling…' : 'Cancel lesson'}
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
      <dialog className="clinic-dialog lesson-dialog" ref={lessonDialog}
        aria-labelledby="lesson-dialog-title" onClose={() => setLessonDraft(null)}
        onCancel={event => { if (booking) event.preventDefault() }}>
        <h2 id="lesson-dialog-title">Confirm private lesson</h2>
        {lessonDraft && (
          <form onSubmit={event => {
            event.preventDefault()
            bookLesson(lessonDraft)
          }}>
            <p>{lessonDraft.coach_name} · {lessonDraft.date}</p>
            <p role="status">{lessonDraft.time.slice(0, 5)}–{lessonEnd(lessonDraft.time, lessonDraft.duration_minutes)} PT</p>
            <fieldset disabled={booking}>
              <legend>Duration</legend>
              {[30, 60].map(duration => (
                <label className="lesson-duration-option" key={duration}>
                  <input type="radio" name="lesson-duration" value={duration}
                    checked={lessonDraft.duration_minutes === duration}
                    disabled={!lessonDraft.available_durations.includes(duration)}
                    onChange={() => setLessonDraft({ ...lessonDraft, duration_minutes: duration })} />
                  {duration} minutes
                  {!lessonDraft.available_durations.includes(duration) && ' (unavailable)'}
                </label>
              ))}
              <div className="clinic-enrollment-actions">
                <button type="submit">{booking ? 'Booking…' : 'Book lesson'}</button>
                <button type="button" onClick={() => lessonDialog.current.close()}>Back</button>
              </div>
            </fieldset>
          </form>
        )}
      </dialog>
    </main>
  )
}

export default function App() {
  const [player, setPlayer] = useState(null)
  const [clubs, setClubs] = useState(() => window.location.hash === '#clubs')
  const [checking, setChecking] = useState(true)
  const [creatingAccount, setCreatingAccount] = useState(false)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')

  useEffect(() => {
    function syncInterface() {
      setClubs(window.location.hash === '#clubs')
      setCreatingAccount(false)
      setMessage('')
    }
    window.addEventListener('hashchange', syncInterface)
    return () => window.removeEventListener('hashchange', syncInterface)
  }, [])

  function selectInterface(isClub) {
    window.history.replaceState(null, '', isClub ? '#clubs' : '#calendar')
    setClubs(isClub)
    setCreatingAccount(false)
    setMessage('')
  }

  // On page load, ask FastAPI who owns the browser's login cookie.
  useEffect(() => {
    const controller = new AbortController()

    async function checkSession() {
      try {
        const response = await fetch('/me', { signal: controller.signal })
        if (response.status === 401) return
        if (!response.ok) throw new Error()
        setPlayer(await response.json())
      } catch {
        if (!controller.signal.aborted) {
          setMessage('Could not check your session. Refresh to try again.')
        }
      } finally {
        if (!controller.signal.aborted) setChecking(false)
      }
    }

    checkSession()
    return () => controller.abort()
  }, [])

  async function submitForm(event) {
    event.preventDefault()
    const form = event.currentTarget
    const details = Object.fromEntries(new FormData(form))
    if (!creatingAccount) details.interface = clubs ? 'clubs' : 'players'

    setBusy(true)
    setMessage('')

    try {
      const response = await fetch(creatingAccount ? '/signup' : '/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(details),
      })
      const result = await response.json()

      if (!response.ok) {
        setMessage(
          typeof result.detail === 'string'
            ? result.detail
            : 'Check your entries and try again.'
        )
        return
      }

      if (creatingAccount) {
        form.reset()
        setCreatingAccount(false)
        setMessage('Account created. Sign in with your email and password.')
      } else {
        selectInterface(Boolean(result.staff_role))
        setPlayer(result)
      }
    } catch {
      setMessage('Could not reach the server. Check that FastAPI is running.')
    } finally {
      setBusy(false)
    }
  }

  async function signOut() {
    setBusy(true)
    setMessage('')

    try {
      const response = await fetch('/logout', { method: 'POST' })
      if (!response.ok) throw new Error()
      setCreatingAccount(false)
      selectInterface(clubs)
      setPlayer(null)
    } catch {
      setMessage('Could not sign out. Try again.')
    } finally {
      setBusy(false)
    }
  }

  const title = creatingAccount ? 'Create account' : clubs ? 'Staff sign in' : 'Player sign in'

  return (
    <>
      <nav className="interface-tabs" aria-label="Choose interface">
        {[true, false].map(isClub => (
          <button key={String(isClub)} type="button" aria-pressed={clubs === isClub}
            disabled={busy} onClick={() => {
              if (clubs !== isClub) selectInterface(isClub)
              else if (creatingAccount) setCreatingAccount(false)
            }}>
            {isClub ? 'For Clubs' : 'For Players'}
          </button>
        ))}
      </nav>
      {checking ? <p>Checking your session...</p> : player ? (
        clubs ? (
          <StaffSchedule player={player} signOut={signOut} busy={busy} message={message}
            today={courtNow().slice(0, 10)} moveDate={moveCalendarDate}
            onExpired={() => setPlayer(null)} />
        ) : (
          <CourtAvailability setPlayer={setPlayer} player={player} signOut={signOut} busy={busy} message={message} />
        )
      ) : (
        <main className="auth-card" key={title}>
          <h1>Kim Grant Tennis</h1>
          <h2>{title}</h2>

          <form onSubmit={submitForm}>
            <fieldset disabled={busy}>
              {creatingAccount && (
                <label>
                  Name <input name="name" autoComplete="name" maxLength={100} required />
                </label>
              )}

              <label>
                Email <input name="email" type="email" autoComplete="username" required />
              </label>

              <label>
                Password
                <input
                  name="password"
                  type="password"
                  autoComplete={creatingAccount ? 'new-password' : 'current-password'}
                  minLength={creatingAccount ? 8 : undefined}
                  maxLength={128}
                  required
                />
              </label>

              <button type="submit">{busy ? 'Please wait…' : creatingAccount ? title : 'Sign in'}</button>

              {!clubs && <button
                type="button"
                onClick={() => {
                  setCreatingAccount(!creatingAccount)
                  setMessage('')
                }}
              >
                {creatingAccount ? 'Back to sign in' : 'Create an account'}
              </button>}
            </fieldset>
          </form>

          {message && <p role="status">{message}</p>}
        </main>
      )}
    </>
  )
}
