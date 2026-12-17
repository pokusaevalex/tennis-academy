import { useEffect, useState } from 'react'

const sections = [
  ['Contact details', [
    ['first_name', 'First name', 'given-name'],
    ['last_name', 'Last name', 'family-name'],
    ['email', 'Email (read-only)', 'email'],
    ['phone', 'Phone number', 'tel'],
  ]],
  ['Address (optional)', [
    ['street_address', 'Street address', 'address-line1'],
    ['city', 'City', 'address-level2'],
    ['state', 'State or province', 'address-level1'],
    ['zip_code', 'ZIP or postal code', 'postal-code'],
    ['country', 'Country', 'country-name'],
  ]],
]

async function requestProfile(options) {
  const response = await fetch('/profile', { cache: 'no-store', ...options })
  if (response.status === 401) throw new Error('Your session expired. Please sign in again.')
  if (response.status === 422) throw new Error('Check the format and length of your entries.')
  if (!response.ok) throw new Error('Could not access your profile. Please try again.')
  return response.json()
}

export default function ProfilePage({ onSaved }) {
  const [profile, setProfile] = useState(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [saved, setSaved] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    requestProfile({ signal: controller.signal }).then(setProfile).catch(err => {
      if (!controller.signal.aborted) setError(err.message)
    })
    return () => controller.abort()
  }, [])

  async function save(event) {
    event.preventDefault()
    setError('')
    setSaved(false)
    const values = Object.fromEntries(Array.from(new FormData(event.currentTarget),
      ([key, value]) => [key, value.trim()]))
    const changes = Object.fromEntries(Object.entries(values)
      .filter(([key, value]) => value !== (profile[key] ?? ''))
      .map(([key, value]) => [key, value || null]))
    if (!Object.keys(changes).length) return setError('There are no changes to save.')
    if ('first_name' in changes || 'last_name' in changes) {
      if (!values.first_name || (profile.last_name && !values.last_name) ||
        (values.first_name + ' ' + values.last_name).trim().length > 100) {
        return setError('Check your name. Use up to 100 characters including the space.')
      }
    }
    if (values.phone && (!/^\+?[0-9 ().-]+$/.test(values.phone) ||
      !/^\d{7,15}$/.test(values.phone.replace(/\D/g, '')))) {
      return setError('Enter a phone number with 7 to 15 digits.')
    }
    if (values.zip_code && !/^[A-Za-z0-9][A-Za-z0-9 -]{1,14}$/.test(values.zip_code)) {
      return setError('Use 2 to 15 letters, numbers, spaces or hyphens for your postal code.')
    }
    setSaving(true)
    try {
      const updated = await requestProfile({
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(changes),
      })
      setProfile(updated)
      onSaved(updated.name)
      setSaved(true)
    } catch (err) {
      setError(err.message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <section className="family-page profile-page" aria-labelledby="profile-title">
      <h1 id="profile-title" tabIndex={-1}>Personal Information</h1>
      {!profile && !error && <p role="status">Loading your profile...</p>}
      {profile && (
        <form key={JSON.stringify(profile)} onSubmit={save}
          onChange={() => { setSaved(false); setError('') }}>
          {sections.map(([title, fields]) => (
            <section className="family-card" key={title}>
              <h2>{title}</h2>
              <fieldset disabled={saving} aria-label={title}>
                {fields.map(([key, label, token]) => (
                  <label key={key} className={key === 'street_address' ? 'profile-street' : ''}>
                    {label}
                    <input name={key === 'email' ? undefined : key} autoComplete={token}
                      type={key === 'phone' ? 'tel' : 'text'} readOnly={key === 'email'}
                      required={key === 'first_name' || (key === 'last_name' && !!profile.last_name)}
                      maxLength={({ street_address: 200, phone: 32, zip_code: 15 })[key] ?? 100}
                      defaultValue={profile[key] ?? ''} />
                  </label>
                ))}
              </fieldset>
            </section>
          ))}
          <div className="profile-actions">
            <button type="reset" disabled={saving} onClick={() => { setError(''); setSaved(false) }}>
              Reset
            </button>
            <button type="submit" disabled={saving}>{saving ? 'Saving...' : 'Save changes'}</button>
          </div>
        </form>
      )}
      {error && <p role="alert">{error}</p>}
      {saved && <p role="status">Your personal information has been saved.</p>}
    </section>
  )
}
