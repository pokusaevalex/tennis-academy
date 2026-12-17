import { useEffect, useRef, useState } from 'react'

const participantsPath = '/family/participants'

async function readParticipantsResponse(response, fallback) {
  if (response.status === 401) throw new Error('Your session expired. Sign in again to manage your family.')
  const result = await response.json().catch(() => null)
  if (!response.ok || result === null) {
    throw new Error(typeof result?.detail === 'string' ? result.detail : fallback)
  }
  return result
}

export default function FamilyPage() {
  const [participants, setParticipants] = useState(null)
  const [loadError, setLoadError] = useState('')
  const [loadAttempt, setLoadAttempt] = useState(0)
  const [name, setName] = useState('')
  const [lastName, setLastName] = useState('')
  const [editing, setEditing] = useState(null)
  const [archiving, setArchiving] = useState(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [archiveError, setArchiveError] = useState('')
  const [message, setMessage] = useState('')
  const nameInput = useRef(null)
  const archiveDialog = useRef(null)

  useEffect(() => {
    const controller = new AbortController()

    async function load() {
      try {
        const response = await fetch(participantsPath, {
          cache: 'no-store', signal: controller.signal,
        })
        const result = await readParticipantsResponse(response, 'Could not load your family.')
        if (!controller.signal.aborted) setParticipants(result)
      } catch (requestError) {
        if (!controller.signal.aborted) setLoadError(requestError.message)
      }
    }

    load()
    return () => controller.abort()
  }, [loadAttempt])

  const owner = participants?.find(participant => participant.kind === 'self')
  const children = (participants ?? []).filter(participant => participant.kind === 'child')
    .sort((left, right) => left.display_name.localeCompare(right.display_name))
  const active = children.filter(child => !child.archived_at)
  const archived = children.filter(child => child.archived_at)

  function resetForm() {
    setEditing(null)
    setName('')
    setLastName('')
    setError('')
  }

  async function saveParticipant(id, payload, fallback) {
    const response = await fetch(id ? `${participantsPath}/${id}` : participantsPath, {
      method: id ? 'PATCH' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
    const saved = await readParticipantsResponse(response, fallback)
    setParticipants(current => id
      ? current.map(participant => participant.participant_id === id ? saved : participant)
      : [...current, saved])
    return saved
  }

  async function submitChild(event) {
    event.preventDefault()
    setError('')
    setMessage('')
    if (!name.trim() || !lastName.trim() || name.trim().length + lastName.trim().length >= 100) {
      setError('Enter both names, up to 100 characters including the space.')
      return
    }

    setSaving(true)
    try {
      const saved = await saveParticipant(editing?.participant_id, { first_name: name.trim(), last_name: lastName.trim() },
        'Could not save the child profile. Try again.')
      setMessage(editing ? `Saved changes for ${saved.display_name}.` : `Added ${saved.display_name}.`)
      resetForm()
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      setSaving(false)
    }
  }

  async function confirmArchive() {
    setArchiveError('')
    setMessage('')
    setSaving(true)
    try {
      const saved = await saveParticipant(archiving.participant_id, { archived: true },
        'Could not archive the child profile. Try again.')
      if (editing?.participant_id === saved.participant_id) resetForm()
      setMessage(`Archived ${saved.display_name}.`)
      archiveDialog.current?.close()
    } catch (requestError) {
      setArchiveError(requestError.message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <section className="family-page" aria-labelledby="family-title">
      <h1 id="family-title" tabIndex={-1}>My Family</h1>
      {message && <p role="status">{message}</p>}
      {!participants && !loadError && <p role="status">Loading your family…</p>}
      {loadError && (
        <div className="family-card">
          <p role="alert">{loadError}</p>
          <button type="button" onClick={() => {
            setLoadError('')
            setLoadAttempt(attempt => attempt + 1)
          }}>Try again</button>
        </div>
      )}
      {participants && (
        <div className="family-layout">
          <div className="family-members">
            <section className="family-card" aria-labelledby="family-owner-title">
              <h2 id="family-owner-title">Account owner</h2>
              <p className="family-owner-name">{owner?.display_name}</p>
            </section>
            <section className="family-card" aria-labelledby="family-children-title">
              <h2 id="family-children-title">Children</h2>
              {active.length === 0 && <p>No active child profiles.</p>}
              {active.length > 0 && (
                <ul className="family-list" role="list">
                  {active.map(child => (
                    <li key={child.participant_id}>
                      <strong>{child.display_name}</strong>
                      <div className="family-actions">
                        <button type="button" disabled={saving} aria-label={`Edit ${child.display_name}`}
                          onClick={() => {
                            setEditing(child)
                            setName(child.first_name)
                            setLastName(child.last_name)
                            setError('')
                            nameInput.current.focus()
                          }}>Edit</button>
                        <button type="button" disabled={saving} aria-label={`Archive ${child.display_name}`}
                          onClick={() => {
                            setArchiving(child)
                            setArchiveError('')
                            archiveDialog.current.showModal()
                          }}>Archive</button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
              {archived.length > 0 && (
                <details className="family-archived">
                  <summary>Archived profiles ({archived.length})</summary>
                  <ul>{archived.map(child => <li key={child.participant_id}>{child.display_name}</li>)}</ul>
                </details>
              )}
            </section>
          </div>
          <section className="family-card family-editor" aria-labelledby="family-form-title">
            <h2 id="family-form-title">{editing ? 'Edit child profile' : 'Add a child'}</h2>
            <form onSubmit={submitChild}>
              <fieldset disabled={saving}>
                <label>
                  First name
                  <input ref={nameInput} value={name} onChange={event => setName(event.target.value)}
                    required maxLength={100} />
                </label>
                <label>
                  Last name
                  <input value={lastName} onChange={event => setLastName(event.target.value)}
                    required maxLength={100} />
                </label>
                <div className="family-actions">
                  <button type="submit">{saving ? 'Please wait…' : editing ? 'Save changes' : 'Add child'}</button>
                  {editing && <button type="button" onClick={resetForm}>Cancel edit</button>}
                </div>
              </fieldset>
            </form>
            {error && <p role="alert">{error}</p>}
          </section>
        </div>
      )}
      <dialog ref={archiveDialog} className="family-dialog" aria-labelledby="family-archive-title"
        aria-describedby="family-archive-description"
        onClose={() => setArchiving(null)}
        onCancel={event => {
          if (saving) event.preventDefault()
        }}>
        <h2 id="family-archive-title">Archive {archiving?.display_name}?</h2>
        <p id="family-archive-description">This removes the profile from your active family list. Its history is kept.</p>
        {archiveError && <p role="alert">{archiveError}</p>}
        <form className="family-actions" onSubmit={event => {
          event.preventDefault()
          confirmArchive()
        }}>
          <button type="button" disabled={saving} onClick={() => archiveDialog.current.close()}>Keep profile</button>
          <button type="submit" disabled={saving}>{saving ? 'Archiving…' : 'Archive profile'}</button>
        </form>
      </dialog>
    </section>
  )
}
