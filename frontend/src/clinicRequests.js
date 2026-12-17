export async function fetchClinic(path, signal, options) {
  const response = await fetch(path, { signal, cache: 'no-store', ...options })
  if (response.status === 401) throw new Error('Your session expired. Sign in again to manage clinics.')
  const data = await response.json().catch(() => null)
  if (!response.ok || data === null) {
    const error = new Error(typeof data?.detail === 'string'
      ? data.detail : 'Clinic information could not be loaded. Please try again.')
    error.status = response.status
    throw error
  }
  return data
}
