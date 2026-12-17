import { useEffect, useRef, useState } from 'react'
import { fetchClinic } from './clinicRequests.js'
import './ClinicsPage.css'

const pacific = 'America/Los_Angeles'
const dateKey = new Intl.DateTimeFormat('sv-SE', {
  timeZone: pacific, year: 'numeric', month: '2-digit', day: '2-digit',
})
const prettyDate = new Intl.DateTimeFormat('en-US', {
  timeZone: pacific, weekday: 'short', month: 'short', day: 'numeric', year: 'numeric',
})
const clock = new Intl.DateTimeFormat('en-US', {
  timeZone: pacific, hour: 'numeric', minute: '2-digit',
})
const categoryColors = {
  'red-ball-mini': 'red', 'red-ball': 'red', 'orange-ball': 'orange',
  'green-ball': 'green', 'yellow-ball': 'yellow',
  'yellow-ball-intermediate-3': 'yellow', 'adult-clinic': 'green',
}
const emptyFilters = { search: '', categories: [], from: '', to: '' }

export function CategoryBadge({ name, slug }) {
  return (
    <span className="clinic-badge">
      <span className="clinic-ball" data-color={categoryColors[slug]} aria-hidden="true" />
      {name}
    </span>
  )
}

export function ClinicFacts({ clinic }) {
  return (
    <dl className="clinic-facts">
      <div><dt>Location</dt><dd>Winter Lodge · Court {clinic.court_id}</dd></div>
      <div><dt>Coach</dt><dd>{clinic.coach_name}</dd></div>
      <div className="clinic-date-fact">
        <dt>When</dt>
        <dd>
          <time dateTime={clinic.starts_at}>{prettyDate.format(new Date(clinic.starts_at))}</time>
          <span>{clock.format(new Date(clinic.starts_at))} – {clock.format(new Date(clinic.ends_at))} PT
            {dateKey.format(new Date(clinic.starts_at)) !== dateKey.format(new Date(clinic.ends_at))
              && ` · ends ${prettyDate.format(new Date(clinic.ends_at))}`}
          </span>
        </dd>
      </div>
    </dl>
  )
}

export function ClinicSpots({ clinic }) {
  const full = clinic.remaining_regular + clinic.remaining_drop_in === 0
  return (
    <div className="clinic-spots">
      <span className="clinic-availability" data-full={full}>{full ? 'Full' : 'Available'}</span>
      <span><strong>{clinic.remaining_regular}</strong> regular · <strong>{clinic.remaining_drop_in}</strong> drop-in</span>
    </div>
  )
}

export default function ClinicsPage() {
  const [catalog, setCatalog] = useState(null)
  const [error, setError] = useState('')
  const [reload, setReload] = useState(0)
  const [filters, setFilters] = useState(emptyFilters)
  const [filtersOpen, setFiltersOpen] = useState(false)
  const [sort, setSort] = useState('soonest')
  const [selectedId, setSelectedId] = useState(null)
  const [details, setDetails] = useState(null)
  const [detailsError, setDetailsError] = useState('')
  const [detailsReload, setDetailsReload] = useState(0)
  const dialog = useRef(null)

  useEffect(() => {
    const controller = new AbortController()
    const now = new Date()
    const query = new URLSearchParams({ from_date: dateKey.format(now) })
    Promise.all([
      fetchClinic('/clinic-categories', controller.signal),
      fetchClinic(`/clinic-sessions?${query}`, controller.signal),
    ]).then(([categories, clinics]) => {
      if (!controller.signal.aborted) {
        setCatalog({ categories, clinics: clinics.filter(clinic => Date.parse(clinic.starts_at) >= now.getTime()) })
      }
    }).catch(requestError => {
      if (!controller.signal.aborted) setError(requestError.message)
    })
    return () => controller.abort()
  }, [reload])

  useEffect(() => {
    if (selectedId === null) return
    const controller = new AbortController()
    fetchClinic(`/clinic-sessions/${selectedId}`, controller.signal).then(clinic => {
      if (!controller.signal.aborted) setDetails(clinic)
    }).catch(requestError => {
      if (!controller.signal.aborted) setDetailsError(requestError.message)
    })
    return () => controller.abort()
  }, [selectedId, detailsReload])

  function changeFilter(key, value) {
    setFilters(current => ({ ...current, [key]: value }))
  }

  function toggleCategory(slug) {
    setFilters(current => ({
      ...current,
      categories: current.categories.includes(slug)
        ? current.categories.filter(category => category !== slug)
        : [...current.categories, slug],
    }))
  }

  const terms = filters.search.trim().toLowerCase()
  const invalidRange = filters.from && filters.to && filters.from > filters.to
  const matches = (catalog?.clinics ?? []).filter(clinic => {
    if (invalidRange) return false
    const day = dateKey.format(new Date(clinic.starts_at))
    const searchable = `${clinic.title} ${clinic.category_name} ${clinic.coach_name} Winter Lodge`.toLowerCase()
    return (!terms || searchable.includes(terms))
      && (!filters.categories.length || filters.categories.includes(clinic.category_slug))
      && (!filters.from || day >= filters.from)
      && (!filters.to || day <= filters.to)
  }).sort((left, right) => {
    const order = Date.parse(left.starts_at) - Date.parse(right.starts_at)
    return sort === 'soonest' ? order : -order
  })
  const hasFilters = Boolean(terms || filters.categories.length || filters.from || filters.to)
  const categoryDescription = catalog?.categories.find(category => category.slug === details?.category_slug)?.description

  return (
    <section className="clinic-browser" aria-labelledby="clinic-browser-title">
      <header className="clinic-hero">
        <img src={`${import.meta.env.BASE_URL}courts/court-3.png`} alt="" />
        <h1 id="clinic-browser-title" tabIndex={-1}>Explore Clinics &amp; Camps</h1>
      </header>

      <div className="clinic-layout">
        <aside className="clinic-sidebar" aria-label="Clinic filters">
          <button className="clinic-filter-toggle" type="button" aria-expanded={filtersOpen}
            aria-controls="clinic-filters" onClick={() => setFiltersOpen(open => !open)}>
            Filters{hasFilters ? ' · Active' : ''} <span aria-hidden="true">{filtersOpen ? '−' : '+'}</span>
          </button>
          <div id="clinic-filters" className="clinic-filters" data-expanded={filtersOpen}>
            <label>
              Search clinics
              <input type="search" placeholder="Clinic, category, or coach" value={filters.search}
                onChange={event => changeFilter('search', event.target.value)} />
            </label>
            <fieldset className="clinic-categories">
              <legend>Category</legend>
              {(catalog?.categories ?? []).map(category => (
                <label className="clinic-checkbox" key={category.slug}>
                  <input type="checkbox" checked={filters.categories.includes(category.slug)}
                    onChange={() => toggleCategory(category.slug)} />
                  <CategoryBadge name={category.name} slug={category.slug} />
                </label>
              ))}
            </fieldset>
            <fieldset className="clinic-date-inputs">
              <legend>Date range</legend>
              <label>From <input type="date" value={filters.from}
                onChange={event => changeFilter('from', event.target.value)} /></label>
              <label>To <input type="date" value={filters.to}
                onChange={event => changeFilter('to', event.target.value)} /></label>
              {invalidRange && <p role="alert">Choose an end date on or after the start date.</p>}
            </fieldset>
            <button className="clinic-clear" type="button" onClick={() => setFilters(emptyFilters)}>
              Clear filters
            </button>
          </div>
        </aside>

        <section className="clinic-results" aria-label="Clinic results">
          <div className="clinic-toolbar">
            <p role="status">{catalog
              ? `${matches.length} matching ${matches.length === 1 ? 'clinic' : 'clinics'}`
              : error ? 'Clinic results unavailable' : 'Loading clinics…'}</p>
            <label>Sort by<select value={sort} onChange={event => setSort(event.target.value)}>
              <option value="soonest">Upcoming date</option>
              <option value="latest">Latest date</option>
            </select></label>
          </div>
          {error && (
            <div className="clinic-state">
              <p role="alert">{error}</p>
              <button type="button" onClick={() => {
                setError('')
                setReload(value => value + 1)
              }}>Try again</button>
            </div>
          )}
          {catalog && matches.length === 0 && (
            <div className="clinic-state">
              <h2>{hasFilters ? 'No clinics match your filters' : 'No upcoming clinics'}</h2>
              {hasFilters && <button type="button" onClick={() => setFilters(emptyFilters)}>Clear filters</button>}
            </div>
          )}
          <div className="clinic-card-grid">
            {matches.map(clinic => (
              <article className="clinic-list-card" key={clinic.session_id}
                data-color={categoryColors[clinic.category_slug]}>
                <CategoryBadge name={clinic.category_name} slug={clinic.category_slug} />
                <h2>{clinic.title}</h2>
                <ClinicFacts clinic={clinic} />
                <ClinicSpots clinic={clinic} />
                <button className="clinic-details-button" type="button" aria-haspopup="dialog"
                  aria-label={`View details for ${clinic.title}`}
                  onClick={() => {
                    setDetails(null)
                    setDetailsError('')
                    setSelectedId(clinic.session_id)
                    dialog.current.showModal()
                  }}>View Details <span aria-hidden="true">↗</span></button>
              </article>
            ))}
          </div>
        </section>
      </div>

      <dialog className="clinic-dialog" ref={dialog} aria-labelledby="clinic-dialog-title"
        onClose={() => setSelectedId(null)}>
        <div className="clinic-dialog-header">
          <div>
            {details && <CategoryBadge name={details.category_name} slug={details.category_slug} />}
            <h2 id="clinic-dialog-title">{details?.title ?? 'Clinic details'}</h2>
          </div>
          <button type="button" aria-label="Close clinic details" onClick={() => dialog.current.close()}>×</button>
        </div>
        {!details && !detailsError && <p role="status">Loading clinic details…</p>}
        {detailsError && (
          <div>
            <p role="alert">{detailsError}</p>
            <button type="button" onClick={() => {
              setDetailsError('')
              setDetailsReload(value => value + 1)
            }}>Try again</button>
          </div>
        )}
        {details && (
          <>
            {categoryDescription && <p className="clinic-description">{categoryDescription}</p>}
            <ClinicFacts clinic={details} />
            <ClinicSpots clinic={details} />
            <div className="clinic-registration-action">
              {details.enrollment_open && details.remaining_regular + details.remaining_drop_in > 0 ? (
                <a className="clinic-primary-link" href={`#clinic-register/${details.session_id}`}
                  onClick={() => dialog.current.close()}>Register</a>
              ) : (
                <>
                  <button type="button" disabled>Register</button>
                  <p>{details.enrollment_open ? 'All spots are filled.' : 'Registration is closed for this clinic.'}</p>
                </>
              )}
            </div>
          </>
        )}
      </dialog>
    </section>
  )
}
