const url = process.env.CHECKOUT_URL ?? 'http://checkout:8080'
let pending = 0

setInterval(async () => {
  if (pending >= 12) return
  pending++
  try {
    const response = await fetch(url + '/checkout', {
      method: 'POST',
      signal: AbortSignal.timeout(5500),
    })
    await response.arrayBuffer()
    if (!response.ok) console.error('Checkout HTTP', response.status)
  } catch (error) {
    console.error('Checkout unavailable:', error.message)
  } finally {
    pending--
  }
}, 500)
