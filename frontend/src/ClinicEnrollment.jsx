import { useEffect, useRef, useState } from 'react'
import { CategoryBadge, ClinicFacts, ClinicSpots } from './ClinicsPage.jsx'
import { fetchClinic } from './clinicRequests.js'

const enrollmentPath = '/clinic-enrollments'
const seatNames = { regular: 'Regular', drop_in: 'Drop-in' }

function ClinicSummary({ clinic, children }) {
  return (
    <article className="clinic-list-card">
      <CategoryBadge name={clinic.category_name} slug={clinic.category_slug} />
      <h2>{clinic.title}</h2>
      <ClinicFacts clinic={clinic} />
      {children}
    </article>
  )
}

export function ClinicRegistration({ sessionId }) {
  const [data, setData] = useState(null)
  const [participantId, setParticipantId] = useState('')
  const [seat, setSeat] = useState('regular')
  const [saving, setSaving] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [error, setError] = useState('')
  const [reload, setReload] = useState(0)
  const [confirmation, setConfirmation] = useState(null)
  const successTitle = useRef(null)
  const endpoint = `/clinic-sessions/${sessionId}`

  useEffect(() => {
    const controller = new AbortController()
    Promise.all([
      fetchClinic(endpoint, controller.signal),
      fetchClinic('/family/participants', controller.signal),
    ]).then(([clinic, profiles]) => {
      if (controller.signal.aborted) return
      const participants = profiles.filter(profile => !profile.archived_at)
      setData({ clinic, participants })
      setParticipantId(current => participants.some(profile => String(profile.participant_id) === current)
        ? current : String(participants.find(profile => profile.kind === 'self')?.participant_id ?? ''))
      setSeat(current => {
        if (current === 'regular' && !clinic.remaining_regular && clinic.remaining_drop_in) return 'drop_in'
        if (current === 'drop_in' && !clinic.remaining_drop_in && clinic.remaining_regular) return 'regular'
        return current
      })
    }).catch(requestError => {
      if (!controller.signal.aborted) setLoadError(requestError.message)
    })
    return () => controller.abort()
  }, [endpoint, reload])

  useEffect(() => {
    if (confirmation) successTitle.current?.focus()
  }, [confirmation])

  async function confirm(event) {
    event.preventDefault()
    setSaving(true)
    setError('')
    try {
      const result = await fetchClinic(`${endpoint}/enrollments`, undefined, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ participant_id: Number(participantId), seat_type: seat }),
      })
      setConfirmation(result)
    } catch (requestError) {
      setError(requestError.message)
      if (requestError.status === 409 || requestError.status === 404) {
        setData(null)
        setReload(attempt => attempt + 1)
      }
    } finally {
      setSaving(false)
    }
  }

  if (confirmation) {
    return (
      <section className="clinic-enrollment-page" aria-labelledby="clinic-success">
        <h1 id="clinic-success" ref={successTitle} tabIndex={-1}>Registration confirmed</h1>
        <p className="clinic-enrollment-intro">
          {confirmation.enrollment.participant_name} has a {seatNames[confirmation.enrollment.seat_type].toLowerCase()} spot.
        </p>
        <ClinicSummary clinic={confirmation.clinic}><ClinicSpots clinic={confirmation.clinic} /></ClinicSummary>
        <div className="clinic-enrollment-actions">
          <a className="clinic-primary-link" href="#my-clinics">My Clinics</a>
          <a href="#clinics-camps">Back to Clinics &amp; Camps</a>
        </div>
      </section>
    )
  }

  const clinic = data?.clinic
  const seatAvailable = clinic?.[seat === 'regular' ? 'remaining_regular' : 'remaining_drop_in'] > 0
  return (
    <section className="clinic-enrollment-page" aria-labelledby="clinic-register-title">
      <h1 id="clinic-register-title" tabIndex={-1}>Confirm clinic registration</h1>
      {error && <p role="alert">{error}</p>}
      {loadError && <div className="clinic-state"><p role="alert">{loadError}</p>
        <button type="button" onClick={() => {
          setLoadError('')
          setReload(attempt => attempt + 1)
        }}>Try again</button>
      </div>}
      {!data && !loadError && <p role="status">Loading registration…</p>}
      {data && (
        <div className="clinic-register-layout">
          <ClinicSummary clinic={clinic}><ClinicSpots clinic={clinic} /></ClinicSummary>
          <form className="clinic-state" onSubmit={confirm}>
            <fieldset disabled={saving || !clinic.enrollment_open}>
              <label>Participant
                <select required value={participantId} onChange={event => setParticipantId(event.target.value)}>
                  <option value="" disabled>Select a participant</option>
                  {data.participants.map(profile => (
                    <option key={profile.participant_id} value={profile.participant_id}>
                      {profile.display_name}{profile.kind === 'self' ? ' (you)' : ''}
                    </option>
                  ))}
                </select>
              </label>
              <label>Spot type
                <select value={seat} onChange={event => setSeat(event.target.value)}>
                  <option value="regular" disabled={!clinic.remaining_regular}>Regular ({clinic.remaining_regular} left)</option>
                  <option value="drop_in" disabled={!clinic.remaining_drop_in}>Drop-in ({clinic.remaining_drop_in} left)</option>
                </select>
              </label>
              <button type="submit" disabled={saving || !participantId || !seatAvailable}>
                {saving ? 'Registering…' : 'Confirm Registration'}
              </button>
            </fieldset>
            {!clinic.enrollment_open && <p role="status">Registration is closed for this clinic.</p>}
          </form>
        </div>
      )}
      <div className="clinic-enrollment-actions"><a href="#clinics-camps">Back</a></div>
    </section>
  )
}

const clinicTabs = { upcoming: 'Upcoming', past: 'Past', cancelled: 'Cancelled' }

export function MyClinics() {
  const [registrations, setRegistrations] = useState(null)
  const [tab, setTab] = useState('upcoming')
  const [loadError, setLoadError] = useState('')
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const [reload, setReload] = useState(0)
  const [cancelling, setCancelling] = useState(null)

  useEffect(() => {
    const controller = new AbortController()
    fetchClinic(enrollmentPath, controller.signal).then(result => {
      if (!controller.signal.aborted) setRegistrations(result)
    }).catch(requestError => {
      if (!controller.signal.aborted) setLoadError(requestError.message)
    })
    return () => controller.abort()
  }, [reload])

  async function cancel(enrollment) {
    if (!window.confirm(`Cancel ${enrollment.participant_name}’s registration for ${enrollment.title}?`)) return
    setCancelling(enrollment.enrollment_id)
    setError('')
    setMessage('')
    try {
      const result = await fetchClinic(`${enrollmentPath}/${enrollment.enrollment_id}`, undefined, { method: 'DELETE' })
      setRegistrations(current => current.map(row => row.enrollment_id === enrollment.enrollment_id
        ? result.enrollment : row))
      setReload(attempt => attempt + 1)
      setMessage('Registration cancelled. You can find it under Cancelled.')
    } catch (requestError) {
      setError(requestError.message)
      if (requestError.status === 409 || requestError.status === 404) setReload(attempt => attempt + 1)
    } finally {
      setCancelling(null)
    }
  }

  const matches = (registrations ?? []).filter(record => record.status === tab)
  if (tab !== 'upcoming') matches.reverse()
  return (
    <section className="clinic-enrollment-page" aria-labelledby="my-clinics-title">
      <h1 id="my-clinics-title" tabIndex={-1}>My Clinics</h1>
      <div className="clinic-history-tabs" role="group" aria-label="Registration status">
        {Object.entries(clinicTabs).map(([key, label]) => (
          <button key={key} type="button" aria-pressed={tab === key} onClick={() => setTab(key)}>{label}</button>
        ))}
      </div>
      {message && <p role="status">{message}</p>}
      {error && <p role="alert">{error}</p>}
      {!registrations && !loadError && <p role="status">Loading registrations…</p>}
      {loadError && <div className="clinic-state"><p role="alert">{loadError}</p>
        <button type="button" onClick={() => {
          setLoadError('')
          setReload(attempt => attempt + 1)
        }}>Try again</button>
      </div>}
      {registrations && !matches.length && <p role="status">No {tab} registrations.</p>}
      <div className="clinic-card-grid">
        {matches.map(row => (
          <ClinicSummary key={row.enrollment_id} clinic={row}>
            <p className="clinic-enrollment-participant">{row.participant_name} · {seatNames[row.seat_type]}</p>
            {tab === 'upcoming' && <button type="button" disabled={cancelling !== null}
              onClick={() => cancel(row)}>
              {cancelling === row.enrollment_id ? 'Cancelling…' : 'Cancel registration'}
            </button>}
          </ClinicSummary>
        ))}
      </div>
      <div className="clinic-enrollment-actions"><a href="#clinics-camps">Browse Clinics &amp; Camps</a></div>
    </section>
  )
}
